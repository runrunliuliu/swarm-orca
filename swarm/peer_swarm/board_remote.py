"""`remote_http` Board transport + the `swarm-board` Worker CLI (issue #665 / C1).

`RemoteBoardTransport` is the only network path the remote backend uses: stdlib
`urllib.request`, `Authorization: Bearer` from a pinned token file, `Idempotency-Key` on
every POST, and a bounded exponential-backoff retry for connection errors, 429 and 5xx —
never for other 4xx. Redirects are not followed, so the Bearer header can never leak to a
second host. There is no silent fallback to the local SQLite Board anywhere in this
module: an unreachable or refusing service raises `Refusal`, and `board_client_for`
probes `/healthz` before the plan is allowed to proceed (design §4.1).

`read_token_file` applies the same owner-only rules as `native.read_bearer` /
`forgejo.read_token_file`: regular file, owned by this uid, never group- or
world-readable, never empty. The secret is returned for the Authorization header only.

`cli_main` implements `swarm-board post|list|read|search|healthz` — the thin Worker-facing
command from §3.1.1/§4.2. It speaks only the public HTTP contract: no control-plane paths,
no database credentials, no `orcad` concepts.
"""

import argparse
import json
import os
import re
import stat
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from pathlib import Path

from .errors import refuse

# The plan's `board.remote.endpoint` is the versioned base (e.g. `https://host/v1`),
# so transport paths are relative to it; the server also answers `/healthz` there.
API_PREFIX = "/trials/"
MAX_RESPONSE_BYTES = 8 << 20
DEFAULT_TIMEOUT = 15.0
DEFAULT_RETRIES = 3
DEFAULT_BACKOFF = 0.25
RETRYABLE_STATUS = frozenset({408, 425, 429, 500, 502, 503, 504})
ENV_ENDPOINT = "SWARM_BOARD_ENDPOINT"
ENV_TOKEN_FILE = "SWARM_BOARD_TOKEN_FILE"
ENV_TRIAL = "SWARM_BOARD_TRIAL_ID"

# §4.2 pre-transmission validation (mentor M1 r1 + corrective cycle):
# caller-controlled values are shape-checked *before* they reach the wire,
# mirroring the server's own rules so a malformed request never leaves this
# process. Refusals are `peer_board_request_invalid`.
_TRIAL_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
_REF_RE = re.compile(r"^post_[0-9]{1,12}$")
# No `/`: an idempotency key is persisted in `board_posts.idem_key`, so a
# path-shaped key like `/tmp/example` must be impossible by charset, not by
# post-hoc inspection (mentor escalation).
_IDEM_RE = re.compile(r"^[A-Za-z0-9._~+=-]{1,256}$")
_TAG_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._~+/@-]{0,63}$")
_CONTROL_RE = re.compile(r"[\x00-\x1f\x7f]")
# Mirror of remote_board.service._HOST_PATH_RE — kept as a local copy because the
# client package must not import the server package. An absolute POSIX path,
# drive path or UNC share *anywhere* in caller text is a host-local address and
# never leaves this process. Delimiter set covers Markdown/quote/bracket wrapping
# and the path body accepts non-ASCII characters, so `` `/etc` `` and `/资料/…`
# are caught while `src/x`, `./x`, `a/b`, `#/anchor` and `http://…` stay valid.
_HOST_PATH_RE = re.compile(
    r"(?:^|[\s'\"(=`\[\]<>,;|{}])/(?:[^\s'\"`)\]\\,;|<>`}]+)"
    r"|(?:^|[\s'\"(=`\[\]<>,;|{}])(?:[A-Za-z]:[\\/][^\s'\"`)\]\\,;|<>`}]+)"
    r"|(?:^|[\s'\"(=`\[\]<>,;|{}])(?:\\\\[^\s'\"`)\]\\,;|<>`}]+)")


def _request_invalid(field, reason):
    refuse("peer_board_request_invalid", field=field, reason=reason)


def _check_trial(trial_id):
    if not isinstance(trial_id, str) or not _TRIAL_RE.match(trial_id):
        _request_invalid("trialId", "trial_id_charset")
    return trial_id


def _check_ref(ref):
    if not isinstance(ref, str) or not _REF_RE.match(ref):
        _request_invalid("ref", "post_ref_charset")
    return ref


def _check_idem(idem_key):
    if not isinstance(idem_key, str) or not _IDEM_RE.match(idem_key):
        _request_invalid("idempotencyKey", "idempotency_key_charset")
    return idem_key


def _host_path_free(*values):
    return not any(isinstance(value, str) and _HOST_PATH_RE.search(value)
                   for value in values)


def _check_text_param(field, value, *, max_chars):
    if (not isinstance(value, str) or not value
            or len(value) > max_chars or _CONTROL_RE.search(value)
            or not _host_path_free(value)):
        _request_invalid(field, "param_charset")
    return value


def _check_query(query):
    # A search string is caller text filtered server-side and never echoed; the
    # wire-hygiene rules are presence, length, control characters and the same
    # host-path gate the server applies — a host path must not leave the client
    # even inside a query (mentor corrective cycle).
    if (not isinstance(query, str) or not query
            or len(query) > 256 or _CONTROL_RE.search(query)
            or not _host_path_free(query)):
        _request_invalid("q", "query_charset")
    return query


def _check_tags(tags):
    for tag in tags or ():
        if not isinstance(tag, str) or not _TAG_RE.match(tag.strip()):
            _request_invalid("tags", "tag_charset")
    return tags


def _check_post_text(title, tags, body):
    """Title/body/tags must be host-path-free *before* transmission — the
    server would 422 them anyway, so the refusal happens here instead."""
    if (not isinstance(title, str) or not isinstance(body, str)
            or not _host_path_free(title, body, *(tags or ()))):
        _request_invalid("body", "host_path_in_post_text")
    return title, body


def read_token_file(path):
    """Read the Board bearer token from its pinned file; return the secret once.

    Same boundary as `native.read_bearer`: a regular file owned by this uid, never
    group- or world-readable, never empty. The token is never logged or journaled.
    """
    target = Path(path)
    try:
        info = target.stat()
    except OSError:
        refuse("peer_board_token_invalid", field="board.remote.tokenFile",
               reason="token_unreadable", path=str(target))
    if not target.is_file() or info.st_uid != os.getuid():
        refuse("peer_board_token_invalid", field="board.remote.tokenFile",
               reason="token_must_be_owned_regular_file")
    if stat.S_IMODE(info.st_mode) & 0o077:
        refuse("peer_board_token_invalid", field="board.remote.tokenFile",
               reason="token_must_not_be_group_or_world_readable")
    raw = target.read_bytes().strip()
    if not raw:
        refuse("peer_board_token_invalid", field="board.remote.tokenFile",
               reason="token_empty")
    try:
        return raw.decode("utf-8")
    except UnicodeDecodeError:
        refuse("peer_board_token_invalid", field="board.remote.tokenFile",
               reason="token_not_utf8")


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """Never follow a redirect: a 3xx becomes an HTTPError, so `Authorization`
    can never be re-sent to a host the service did not name."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _default_opener():
    return urllib.request.build_opener(_NoRedirect)


class RemoteBoardTransport:
    """One Board service endpoint + one bearer token; JSON in, JSON out."""

    def __init__(self, endpoint, token, *, timeout=DEFAULT_TIMEOUT,
                 retries=DEFAULT_RETRIES, backoff=DEFAULT_BACKOFF,
                 opener=None, sleep=None):
        if not isinstance(endpoint, str) or not endpoint.strip():
            refuse("peer_board_endpoint_invalid", reason="endpoint_required")
        endpoint = endpoint.strip().rstrip("/")
        if not endpoint.startswith(("https://", "http://")):
            refuse("peer_board_endpoint_invalid", reason="http_url_required")
        if not isinstance(token, str) or not token.strip():
            refuse("peer_board_token_invalid", reason="token_empty")
        self.endpoint = endpoint
        self._token = token.strip()
        self._timeout = float(timeout)
        self._retries = max(0, int(retries))
        self._backoff = float(backoff)
        self._opener = opener or _default_opener()
        self._sleep = sleep if sleep is not None else time.sleep

    # -- transport -------------------------------------------------------------------

    def _request(self, method, path, *, params=None, payload=None,
                 extra_headers=None):
        url = self.endpoint + path
        if params:
            flat = []
            for key, value in params:
                if value is None:
                    continue
                if isinstance(value, (list, tuple)):
                    for item in value:
                        flat.append((key, item))
                else:
                    flat.append((key, value))
            if flat:
                url += "?" + urllib.parse.urlencode(flat)
        data = None
        headers = {"Authorization": "Bearer " + self._token,
                   "Accept": "application/json"}
        if payload is not None:
            data = json.dumps(payload).encode("utf-8")
            headers["Content-Type"] = "application/json"
        if extra_headers:
            headers.update(extra_headers)
        request = urllib.request.Request(url, data=data, method=method,
                                         headers=headers)
        attempt = 0
        while True:
            try:
                with self._opener.open(request, timeout=self._timeout) as response:
                    raw = response.read(MAX_RESPONSE_BYTES + 1)
                break
            except urllib.error.HTTPError as error:
                detail = self._error_detail(error)
                if error.code in RETRYABLE_STATUS and attempt < self._retries:
                    self._sleep(self._backoff * (2 ** attempt))
                    attempt += 1
                    continue
                refuse("peer_board_refused", status=error.code,
                             error=detail.get("error"),
                             message=detail.get("message"))
            except (urllib.error.URLError, TimeoutError, OSError) as error:
                if attempt < self._retries:
                    self._sleep(self._backoff * (2 ** attempt))
                    attempt += 1
                    continue
                refuse("peer_board_unreachable",
                             reason=type(error).__name__,
                             detail=str(error)[:300])
        if len(raw) > MAX_RESPONSE_BYTES:
            refuse("peer_board_malformed_response",
                         reason="response_too_large")
        try:
            document = json.loads(raw.decode("utf-8")) if raw else {}
        except (UnicodeDecodeError, ValueError):
            refuse("peer_board_malformed_response",
                         reason="response_not_json")
        if not isinstance(document, dict):
            refuse("peer_board_malformed_response",
                         reason="response_not_object")
        if document.get("ok") is False:
            error = document.get("error") or "board_error"
            details = document.get("details") or {}
            refuse("peer_board_refused", error=error,
                         status=details.get("status"),
                         details=details)
        return document

    @staticmethod
    def _error_detail(error):
        try:
            raw = error.read(8192)
            document = json.loads(raw.decode("utf-8", "replace"))
            if isinstance(document, dict):
                return {"error": document.get("error"),
                        "message": document.get("details") or document}
        except (OSError, ValueError):
            pass
        return {"error": None, "message": "http_%d" % error.code}

    # -- endpoints -------------------------------------------------------------------

    def healthz(self):
        """The startup probe: GET {endpoint}/healthz must answer ok:true."""
        document = self._request("GET", "/healthz")
        if document.get("ok") is not True:
            refuse("peer_board_unreachable", reason="healthz_not_ok")
        return True

    def _trial_path(self, trial_id, suffix=""):
        return (API_PREFIX
                + urllib.parse.quote(_check_trial(trial_id), safe="") + suffix)

    def list_posts(self, trial_id, *, tag=None, scope_prefix=None, since_seq=0,
                   active_only=False, limit=None):
        if tag is not None:
            _check_text_param("tag", tag, max_chars=64)
        if scope_prefix is not None:
            _check_text_param("scope_prefix", scope_prefix, max_chars=4096)
        params = []
        if tag:
            params.append(("tag", tag))
        if scope_prefix:
            params.append(("scope_prefix", scope_prefix))
        if since_seq:
            params.append(("since_seq", int(since_seq)))
        if active_only:
            params.append(("active_only", "true"))
        if limit is not None:
            params.append(("limit", int(limit)))
        return self._request("GET", self._trial_path(trial_id, "/posts"),
                             params=params)

    def get_post(self, trial_id, ref):
        return self._request(
            "GET", self._trial_path(trial_id, "/posts/"
                                    + urllib.parse.quote(_check_ref(ref),
                                                          safe="")))

    def search(self, trial_id, query, *, scope_prefix=None, limit=None):
        _check_query(query)
        if scope_prefix is not None:
            _check_text_param("scope_prefix", scope_prefix, max_chars=4096)
        params = [("q", query)]
        if scope_prefix:
            params.append(("scope_prefix", scope_prefix))
        if limit is not None:
            params.append(("limit", int(limit)))
        return self._request("GET", self._trial_path(trial_id, "/search"),
                             params=params)

    def snapshot(self, trial_id, *, focus_scopes=None, max_bytes=None,
                 main_head=None, generation=None):
        params = []
        for scope in focus_scopes or ():
            params.append(("focusScope",
                           _check_text_param("focusScope", scope,
                                             max_chars=4096)))
        if max_bytes is not None:
            params.append(("maxBytes", int(max_bytes)))
        if main_head:
            params.append(("mainHead",
                           _check_text_param("mainHead", main_head,
                                             max_chars=128)))
        if generation is not None:
            params.append(("generation", int(generation)))
        return self._request("GET", self._trial_path(trial_id, "/snapshot"),
                             params=params)

    def create_post(self, trial_id, *, title, tags, body, idem_key):
        tags = list(_check_tags(tags) or ())
        title, body = _check_post_text(title, tags, body)
        return self._request(
            "POST", self._trial_path(trial_id, "/posts"),
            payload={"title": title, "tags": tags, "body": body},
            extra_headers={"Idempotency-Key": _check_idem(idem_key)})

    def expire_claims(self, trial_id):
        return self._request("POST", self._trial_path(trial_id, "/claims/expire"))


# -- swarm-board CLI -----------------------------------------------------------------


def _emit(document, *, as_json=True):
    if as_json:
        sys.stdout.write(json.dumps(document, indent=2, sort_keys=True) + "\n")
    else:
        sys.stdout.write(str(document) + "\n")


def _client_from_args(args):
    endpoint = args.endpoint or os.environ.get(ENV_ENDPOINT, "")
    token_file = args.token_file or os.environ.get(ENV_TOKEN_FILE, "")
    trial = args.trial or os.environ.get(ENV_TRIAL, "")
    if not endpoint:
        refuse("peer_board_endpoint_invalid", reason="endpoint_required",
                     env=ENV_ENDPOINT)
    if not token_file:
        refuse("peer_board_token_invalid", reason="token_file_required",
                     env=ENV_TOKEN_FILE)
    if not trial:
        refuse("peer_board_trial_required", reason="trial_required",
                     env=ENV_TRIAL)
    token = read_token_file(token_file)
    return RemoteBoardTransport(endpoint, token, timeout=args.timeout,
                                retries=args.retries), trial


def cli_main(argv=None):
    """`swarm-board post|list|read|search|healthz` — the Worker-facing thin command."""
    parser = argparse.ArgumentParser(
        prog="swarm-board",
        description="Peer Swarm remote Board client (pull-only, trial-scoped).")
    parser.add_argument("--endpoint", default=None,
                        help="Board base URL (env %s)" % ENV_ENDPOINT)
    parser.add_argument("--token-file", default=None,
                        help="Bearer token file, mode 0600 (env %s)" % ENV_TOKEN_FILE)
    parser.add_argument("--trial", default=None,
                        help="trialId (env %s)" % ENV_TRIAL)
    parser.add_argument("--timeout", type=float, default=DEFAULT_TIMEOUT)
    parser.add_argument("--retries", type=int, default=DEFAULT_RETRIES)
    sub = parser.add_subparsers(dest="command", required=True)

    healthz = sub.add_parser("healthz", help="probe the Board service")

    post = sub.add_parser("post", help="create a Board post")
    post.add_argument("--title", required=True)
    post.add_argument("--tag", action="append", default=[],
                      help="post tag; repeatable (controlled vocabulary)")
    post.add_argument("--body-file", default=None,
                      help="read the post body from this file ('-' = stdin)")
    post.add_argument("--body", default=None, help="post body inline")
    post.add_argument("--idempotency-key", default=None,
                      help="retry-safe key (default: generated uuid4)")

    listing = sub.add_parser("list", help="list post metadata pages")
    listing.add_argument("--tag", default=None)
    listing.add_argument("--scope-prefix", default=None)
    listing.add_argument("--since-seq", type=int, default=0)
    listing.add_argument("--active-only", action="store_true")
    listing.add_argument("--limit", type=int, default=None)

    read = sub.add_parser("read", help="read one post by ref")
    read.add_argument("ref")

    search = sub.add_parser("search", help="keyword search over posts")
    search.add_argument("query")
    search.add_argument("--scope-prefix", default=None)
    search.add_argument("--limit", type=int, default=None)

    args = parser.parse_args(argv)
    try:
        transport, trial = _client_from_args(args)
        if args.command == "healthz":
            _emit({"ok": True, "healthz": transport.healthz()})
        elif args.command == "post":
            if args.body_file is not None:
                stream = sys.stdin if args.body_file == "-" \
                    else open(args.body_file, "r", encoding="utf-8")
                try:
                    body = stream.read()
                finally:
                    if stream is not sys.stdin:
                        stream.close()
            else:
                body = args.body if args.body is not None else ""
            idem = args.idempotency_key or uuid.uuid4().hex
            result = transport.create_post(trial, title=args.title,
                                           tags=args.tag, body=body,
                                           idem_key=idem)
            _emit(result)
        elif args.command == "list":
            result = transport.list_posts(
                trial, tag=args.tag, scope_prefix=args.scope_prefix,
                since_seq=args.since_seq, active_only=args.active_only,
                limit=args.limit)
            _emit(result)
        elif args.command == "read":
            result = transport.get_post(trial, args.ref)
            _emit(result)
        elif args.command == "search":
            result = transport.search(trial, args.query,
                                      scope_prefix=args.scope_prefix,
                                      limit=args.limit)
            _emit(result)
        return 0
    except Exception as error:  # noqa: BLE001 - CLI boundary: one line, exit 1
        details = getattr(error, "details", {}) or {}
        sys.stderr.write(json.dumps({
            "ok": False, "error": getattr(error, "code", "board_cli_error"),
            "details": details}) + "\n")
        return 1


if __name__ == "__main__":
    sys.exit(cli_main())
