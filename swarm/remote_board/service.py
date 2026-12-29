"""Remote Board HTTP service: the six §3.1.2 endpoints plus `/healthz`.

Stdlib `http.server` only. Every endpoint except `/healthz` requires
`Authorization: Bearer <token>`; tokens are short-lived, sha256-at-rest, and bound to a
logical identity (`trialId`/`nodeId`/`slotId`/`generation`) plus scopes
(`worker`/`observer`/`service`). The service is pull-only by construction: it never
pushes to a Worker, it only answers requests, and every authenticated request lands an
append-only `board_audit` row.

Scope rules: `worker` may post and read; `observer` reads only; `service` (the background
sweeper / future Merge Train intake) may additionally run `claims/expire`. Merge verdicts
are *not* an HTTP endpoint — they enter through `BoardService.record_verdict`, an internal
store input, so the wire stays exactly the six contract endpoints.

Post validation is fail-closed server-side: `bodyMaxBytes`/`titleMaxBytes`, the controlled
vocabulary contract via `board_protocol.classify` (a `malformed` post is refused 422 —
stricter than the local Orca board, which accepts-and-marks; both never promote it), and
the §4.2 host-path gate on title/body text. `Idempotency-Key` is required on POST and the
store replays the original post for a repeated (principal, key) pair.
"""

import json
import re
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from peer_swarm import board_protocol

from . import snapshot as snapshot_module
from .store import (DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT, MAX_SEARCH_LIMIT,
                    SEARCH_LIMIT, SCAN_LIMIT)

API_PREFIX = "/v1/trials/"
HEALTHZ_PATHS = ("/healthz", "/v1/healthz")
SCHEMA_VERSION = 1

DEFAULT_BODY_MAX_BYTES = 65_536
DEFAULT_TITLE_MAX_BYTES = 1_024
MAX_REQUEST_BYTES = 1 << 20
MAX_IDEMPOTENCY_KEY = 256
MAX_TAGS = 16
MAX_TAG_CHARS = 64

# §4.2 host-path gate, applied to post *text* (mentor r1: embedded paths, not only
# anchored values). An absolute POSIX path, drive path or UNC share inside a title or
# body is a host-local address on the center wire and is refused. Relative paths
# (`src/x.py`, `./verify.sh`, `docs/...`, `src/资料/x.py`) are unaffected.
#
# Narrow-cycle hardening: the delimiter set covers Markdown/quote/bracket wrapping
# (`` ` `` `[` `]` `<` `>` `{` `}` `,` `;` `|` `=`) and the path body accepts any
# non-space non-closer — including non-ASCII first characters — so `` `/etc` `` and
# `/资料/…` cannot slip through. `:` stays OUT of the delimiter set so `http://…`
# URLs and `key=a/b` relatives keep working; `#` stays out so `#/anchor` links and
# `./`, `../`, `~/` relatives are untouched.
_HOST_PATH_RE = re.compile(
    r"(?:^|[\s'\"(=`\[\]<>,;|{}])/(?:[^\s'\"`)\]\\,;|<>`}]+)"
    r"|(?:^|[\s'\"(=`\[\]<>,;|{}])(?:[A-Za-z]:[\\/][^\s'\"`)\]\\,;|<>`}]+)"
    r"|(?:^|[\s'\"(=`\[\]<>,;|{}])(?:\\\\[^\s'\"`)\]\\,;|<>`}]+)")

_POST_FIELDS = ("title", "tags", "body")

_MAX_PARAM_CHARS = 4096
_MAX_QUERY_CHARS = 256

# §4.2 wire hygiene: every caller-controlled token that lands in a route, an audit
# row or an error detail is charset-bound *before* it is stored or echoed, so a
# hostile value can never smuggle a host path or an executor-private name onto the
# center wire. Values that fail these shapes are refused, never echoed back.
_TRIAL_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
_REF_RE = re.compile(r"^post_[0-9]{1,12}$")
# No `/`: idem keys persist in `board_posts.idem_key`; a path-shaped key must be
# impossible by charset (mentor corrective cycle — mirrors board_remote._IDEM_RE).
_IDEM_RE = re.compile(r"^[A-Za-z0-9._~+=-]{1,256}$")
_TAG_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._~+/@-]{0,63}$")
_BRANCH_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._~+/@-]{0,255}$")
_HEAD_RE = re.compile(r"^[0-9A-Fa-f]{4,64}$")
_SAFE_VALUE_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._~+/@-]{0,127}$")
_CONTROL_RE = re.compile(r"[\x00-\x1f\x7f]")


def _bad_param(field):
    return _error(400, "board_param_invalid", field=field)


def _host_path_free(*values):
    return not any(_HOST_PATH_RE.search(value) for value in values
                   if isinstance(value, str))


_ROUTE_POSTS = re.compile(r"^/v1/trials/([^/]+)/posts$")
_ROUTE_POST = re.compile(r"^/v1/trials/([^/]+)/posts/([^/]+)$")
_ROUTE_SEARCH = re.compile(r"^/v1/trials/([^/]+)/search$")
_ROUTE_SNAPSHOT = re.compile(r"^/v1/trials/([^/]+)/snapshot$")
_ROUTE_EXPIRE = re.compile(r"^/v1/trials/([^/]+)/claims/expire$")


def _error(status, code, **details):
    return status, {"ok": False, "error": code, "details": details}


def _ok(payload):
    merged = {"ok": True}
    merged.update(payload)
    return 200, merged


class BoardService:
    """Request handling + audit; transport-free so tests can drive it directly."""

    def __init__(self, store, *, body_max_bytes=DEFAULT_BODY_MAX_BYTES,
                 title_max_bytes=DEFAULT_TITLE_MAX_BYTES,
                 default_limit=DEFAULT_LIST_LIMIT, max_limit=MAX_LIST_LIMIT,
                 scan_limit=SCAN_LIMIT, clock=None):
        self.store = store
        self.body_max_bytes = int(body_max_bytes)
        self.title_max_bytes = int(title_max_bytes)
        self.default_limit = int(default_limit)
        self.max_limit = int(max_limit)
        self.scan_limit = int(scan_limit)
        self._clock = clock or snapshot_module._utcnow  # noqa: SLF001

    # -- dispatch ---------------------------------------------------------------------

    def handle(self, method, path, query, headers, body):
        """One HTTP request -> (status, payload dict). Never raises on bad input."""
        parsed = urllib.parse.urlsplit(path)
        route = parsed.path
        params = urllib.parse.parse_qs(parsed.query or query or "",
                                       keep_blank_values=True)
        if route in HEALTHZ_PATHS and method == "GET":
            # Liveness *and* storage readiness: a board that cannot reach its
            # store must not advertise itself as healthy.
            try:
                ready = bool(self.store.ping())
            except Exception:  # noqa: BLE001
                ready = False
            if ready:
                return _ok({"service": "swarm-remote-board",
                            "schemaVersion": SCHEMA_VERSION})
            return 503, {"ok": False, "error": "board_store_unavailable",
                         "details": {}}
        if not route.startswith(API_PREFIX):
            return _error(404, "board_route_unknown")

        identity, auth_status = self._authenticate(headers, params)
        trial_id = self._trial_from(route)
        if auth_status is not None:
            status, payload = auth_status
            return self._finish(method, route, None, status, payload,
                                trial_id=trial_id)
        if trial_id is None or not _TRIAL_RE.match(trial_id):
            return self._finish(method, route, identity, *_bad_param("trialId"),
                                trial_id=trial_id)
        if identity["trialId"] != trial_id:
            return self._finish(method, route, identity, *_error(
                403, "board_trial_mismatch"), trial_id=trial_id)

        handler = self._route(method, route, params, headers, body, identity,
                              trial_id)
        status, payload = handler if handler is not None else _error(
            404, "board_route_unknown")
        return self._finish(method, route, identity, status, payload,
                            trial_id=trial_id, post_ref=self._post_ref(route))

    def _finish(self, method, route, identity, status, payload, *, trial_id,
                post_ref=None):
        """Audit then answer; an audit failure fails the request closed — an
        unaudited read is never served (mentor M1 r1)."""
        if self._audit(method, route, identity, status, trial_id=trial_id,
                       post_ref=post_ref):
            return status, payload
        return _error(503, "board_audit_unavailable")

    def _authenticate(self, headers, params):
        header = ""
        if isinstance(headers, dict):
            header = headers.get("Authorization") or headers.get("authorization") or ""
        elif headers is not None:
            getter = getattr(headers, "get", None)
            if getter:
                header = getter("Authorization") or getter("authorization") or ""
        token = ""
        if header.startswith("Bearer "):
            token = header[len("Bearer "):].strip()
        identity = self.store.resolve_token(token, now=self._clock())
        if identity is None:
            return None, _error(401, "board_unauthorized")
        return identity, None

    @staticmethod
    def _trial_from(route):
        match = re.match(r"^/v1/trials/([^/]+)", route)
        return urllib.parse.unquote(match.group(1)) if match else None

    @staticmethod
    def _post_ref(route):
        match = _ROUTE_POST.match(route)
        if not match:
            return None
        ref = urllib.parse.unquote(match.group(2))
        # Only a charset-valid ref may reach the audit row — a decoded path like
        # "../etc" is refused by the endpoint and must not persist either.
        return ref if _REF_RE.match(ref) else None

    @staticmethod
    def _audit_path(route):
        """The canonical route template for the audit row — never the raw
        request path, which can carry caller-controlled (and invalid) segments
        like an undecodable trial id or a path-shaped ref (mentor corrective
        cycle: audit data is normalized, not verbatim)."""
        for pattern, template in (
                (_ROUTE_POSTS, "/v1/trials/{trialId}/posts"),
                (_ROUTE_POST, "/v1/trials/{trialId}/posts/{ref}"),
                (_ROUTE_SEARCH, "/v1/trials/{trialId}/search"),
                (_ROUTE_SNAPSHOT, "/v1/trials/{trialId}/snapshot"),
                (_ROUTE_EXPIRE, "/v1/trials/{trialId}/claims/expire")):
            if pattern.match(route):
                return template
        if route in HEALTHZ_PATHS:
            return route
        return "/v1/{unmatched}"

    @staticmethod
    def _audit_trial(trial_id):
        """trial_id lands in audit only when it is a valid logical id."""
        return trial_id if isinstance(trial_id, str) \
            and _TRIAL_RE.match(trial_id) else None

    def _audit(self, method, route, identity, status, *, trial_id, post_ref=None):
        """Append the audit row; False on failure so the caller can fail closed."""
        try:
            self.store.audit(
                at=self._clock(), trial_id=self._audit_trial(trial_id),
                identity=identity, method=method,
                path=self._audit_path(route), status=status, post_ref=post_ref)
            return True
        except Exception:  # noqa: BLE001 - surfaced as board_audit_unavailable
            return False

    def _route(self, method, route, params, headers, body, identity, trial_id):
        if method == "POST" and _ROUTE_POSTS.match(route):
            return self._create_post(trial_id, headers, body, identity)
        if method == "GET":
            if _ROUTE_POSTS.match(route):
                return self._list_posts(trial_id, params)
            if _ROUTE_POST.match(route):
                return self._read_post(trial_id, route)
            if _ROUTE_SEARCH.match(route):
                return self._search(trial_id, params)
            if _ROUTE_SNAPSHOT.match(route):
                return self._snapshot(trial_id, params, identity)
        if method == "POST" and _ROUTE_EXPIRE.match(route):
            return self._expire_claims(trial_id, identity)
        return None

    def _has_scope(self, identity, *needed):
        scopes = set(identity.get("scopes") or [])
        return any(scope in scopes for scope in needed)

    # -- endpoints --------------------------------------------------------------------

    def _create_post(self, trial_id, headers, body, identity):
        if not self._has_scope(identity, "worker"):
            return _error(403, "board_scope_required", needed="worker")
        idem = ""
        if isinstance(headers, dict):
            idem = (headers.get("Idempotency-Key")
                    or headers.get("idempotency-key") or "").strip()
        else:
            getter = getattr(headers, "get", None)
            if getter:
                idem = (getter("Idempotency-Key")
                        or getter("idempotency-key") or "").strip()
        if not idem or len(idem) > MAX_IDEMPOTENCY_KEY \
                or not _IDEM_RE.match(idem):
            return _error(400, "board_idempotency_key_required",
                          maxBytes=MAX_IDEMPOTENCY_KEY)
        if not isinstance(body, (bytes, bytearray)):
            return _error(400, "board_body_required")
        if len(body) > MAX_REQUEST_BYTES:
            return _error(413, "board_request_too_large",
                          limit=MAX_REQUEST_BYTES)
        try:
            document = json.loads(bytes(body).decode("utf-8"))
        except (UnicodeDecodeError, ValueError):
            return _error(400, "board_body_invalid_json")
        if not isinstance(document, dict):
            return _error(400, "board_body_invalid_json")
        unknown = sorted(set(document) - set(_POST_FIELDS))
        if unknown:
            # Never echo caller-chosen field names back onto the wire (§4.2).
            return _error(400, "board_body_unknown_field",
                          fieldCount=len(unknown))
        title = document.get("title")
        tags = document.get("tags")
        text = document.get("body")
        if not isinstance(title, str) or not isinstance(text, str):
            return _error(400, "board_body_fields_required",
                          fields=["title", "body"])
        if tags is None:
            tags = []
        if (not isinstance(tags, list) or len(tags) > MAX_TAGS
                or any(not isinstance(tag, str) or not _TAG_RE.match(tag.strip())
                       for tag in tags)):
            return _error(400, "board_tags_invalid",
                          maxTags=MAX_TAGS, maxTagChars=MAX_TAG_CHARS)
        tags = [tag.strip() for tag in tags]
        if not _host_path_free(title, text, *tags):
            return _error(422, "board_host_path_leak",
                          reason="absolute_path_in_post_text")
        title_bytes = len(title.encode("utf-8"))
        body_bytes = len(text.encode("utf-8"))
        if title_bytes > self.title_max_bytes:
            return _error(413, "board_title_too_large",
                          limit=self.title_max_bytes)
        if body_bytes > self.body_max_bytes:
            return _error(413, "board_body_too_large",
                          limit=self.body_max_bytes)

        # The controlled-vocabulary contract, consumer-side identical to the local
        # backend: only `malformed` refuses the write (demoted/other posts store fine
        # and classify the same way on every backend).
        probe = {"postId": "probe", "seq": 0, "author": "probe",
                 "title": title, "tags": list(tags), "body": text,
                 "createdAt": self._clock().isoformat()}
        record = board_protocol.classify(probe)
        if record["status"] == "malformed":
            return _error(422, "board_post_malformed",
                          problems=record["problems"])

        fields = board_protocol.parse_fields(text)
        scope_key = ""
        for key in ("scope", "anchor", "branch"):
            value = fields.get(key, "").strip().lower()
            if value:
                scope_key = " ".join(value.split())
                break
        # Generation is part of the author identity: a respawned generation can
        # neither replay another generation's Idempotency-Key nor retire its claims
        # (mentor M1 r1 — the (trial, author, idem_key) unique index and the
        # retire-by-author rule are both generation-scoped through this string).
        author = "%s/%s#%d" % (identity.get("nodeId") or "?",
                               identity.get("slotId") or "?",
                               int(identity.get("generation") or 0))
        post, replayed = self.store.create_post(
            trial_id, author=author, title=title, tags=list(tags), body=text,
            idem_key=idem, scope_key=scope_key, now=self._clock())
        status_code = 200 if replayed else 201
        return status_code, {"ok": True, "post": self._wire_post(post),
                             "replayed": replayed}

    def _list_posts(self, trial_id, params):
        tag = self._param(params, "tag")
        scope_prefix = self._param(params, "scope_prefix")
        if tag is not None and (len(tag) > MAX_TAG_CHARS
                                or not _TAG_RE.match(tag)):
            return _bad_param("tag")
        if scope_prefix is not None and (len(scope_prefix) > _MAX_PARAM_CHARS
                                         or _CONTROL_RE.search(scope_prefix)
                                         or not _host_path_free(scope_prefix)):
            return _bad_param("scope_prefix")
        since_seq = self._int_param(params, "since_seq", 0, low=0)
        if since_seq is None:
            return _bad_param("since_seq")
        limit = self._int_param(params, "limit", self.default_limit,
                                low=1, high=self.max_limit)
        if limit is None:
            return _bad_param("limit")
        active_only = self._param(params, "active_only", "").lower() in (
            "1", "true", "yes")
        page = self.store.list_posts(trial_id, tag=tag, scope_prefix=scope_prefix,
                                     since_seq=since_seq, limit=limit)
        if active_only:
            overflow = self._scan_overflow(trial_id)
            if overflow is not None:
                return overflow
            page = self._filter_active(trial_id, page)
        return _ok({"page": {"posts": [self._wire_meta(p) for p in page["posts"]],
                             "nextSince": page["nextSince"],
                             "hasMore": page["hasMore"],
                             "highWater": page["highWater"]}})

    def _filter_active(self, trial_id, page):
        """Drop `ok` claims that lifecycle rules retired; other posts pass through.

        The inactive set is computed once over the bounded scan; pages may return
        fewer than `limit` rows (or none while `hasMore` is true) — `nextSince`
        already points past every examined row, so cursors never stall.
        """
        posts = self.store.iter_posts(trial_id, limit=self.scan_limit)
        records, _counts = snapshot_module.classify_trial(posts)
        verdicts = self.store.verdicts(trial_id, limit=self.scan_limit)
        inactive = snapshot_module.inactive_claim_reasons(
            records, now=self._clock(), merge_records=verdicts)
        kept = []
        for meta in page["posts"]:
            ref = meta.get("ref")
            if ref in inactive:
                continue
            kept.append(meta)
        return {"posts": kept, "nextSince": page["nextSince"],
                "hasMore": page["hasMore"], "highWater": page["highWater"]}

    def _read_post(self, trial_id, route):
        ref = urllib.parse.unquote(_ROUTE_POST.match(route).group(2))
        if not _REF_RE.match(ref):
            return _bad_param("ref")
        post = self.store.get_post(trial_id, ref)
        if post is None:
            return _error(404, "board_post_not_found")
        return _ok({"post": self._wire_post(post)})

    def _search(self, trial_id, params):
        query = self._param(params, "q") or self._param(params, "query")
        if (not query or len(query) > _MAX_QUERY_CHARS
                or _CONTROL_RE.search(query)):
            return _error(400, "board_query_required", maxChars=_MAX_QUERY_CHARS)
        if not _host_path_free(query):
            return _error(422, "board_host_path_leak",
                          reason="absolute_path_in_query")
        scope_prefix = self._param(params, "scope_prefix")
        if scope_prefix is not None and (len(scope_prefix) > _MAX_PARAM_CHARS
                                         or _CONTROL_RE.search(scope_prefix)
                                         or not _host_path_free(scope_prefix)):
            return _bad_param("scope_prefix")
        limit = self._int_param(params, "limit", SEARCH_LIMIT,
                                low=1, high=MAX_SEARCH_LIMIT)
        if limit is None:
            return _bad_param("limit")
        results = self.store.search_posts(trial_id, query,
                                          scope_prefix=scope_prefix, limit=limit)
        # The query is never echoed: a search string is caller text and echoing it
        # would put unvalidated content back on the wire (§4.2).
        return _ok({"results": [self._wire_meta(post) for post in results]})

    def _snapshot(self, trial_id, params, identity):
        # §3.1.2 assigns the snapshot to "Node Runner / Integrator" — the service
        # role, never a Worker's worker token or a passive observer.
        if not self._has_scope(identity, "service"):
            return _error(403, "board_scope_required", needed="service")
        raw_scopes = params.get("focusScopes") or params.get("focusScope") or []
        focus_scopes = []
        for item in raw_scopes:
            focus_scopes.extend(part.strip() for part in item.split(",")
                                if part.strip())
        if (len(focus_scopes) > 64
                or any(len(scope) > _MAX_PARAM_CHARS
                       or _CONTROL_RE.search(scope)
                       or not _host_path_free(scope) for scope in focus_scopes)):
            return _bad_param("focusScope")
        max_bytes = self._int_param(
            params, "maxBytes",
            snapshot_module.DEFAULT_SNAPSHOT_MAX_BYTES,
            low=1024, high=1_048_576)
        if max_bytes is None:
            return _bad_param("maxBytes")
        main_head = self._param(params, "mainHead")
        if main_head is not None and (len(main_head) > 128
                                      or _CONTROL_RE.search(main_head)
                                      or not _host_path_free(main_head)):
            return _bad_param("mainHead")
        generation = self._int_param(params, "generation", None, low=0)
        if generation is None and self._param(params, "generation") not in (
                None, ""):
            return _bad_param("generation")
        overflow = self._scan_overflow(trial_id)
        if overflow is not None:
            return overflow
        posts = self.store.iter_posts(trial_id, limit=self.scan_limit)
        verdicts = self.store.verdicts(trial_id, limit=self.scan_limit)
        result = snapshot_module.compile_trial_snapshot(
            trial_id=trial_id, posts=posts, verdicts=verdicts,
            focus_scopes=focus_scopes, max_bytes=max_bytes,
            main_head=main_head, generation=generation, now=self._clock())
        return _ok({"snapshot": result["snapshot"], "bytes": result["bytes"],
                    "truncated": result["truncated"],
                    "globalBytes": result["globalBytes"],
                    "moduleBytes": result["moduleBytes"]})

    def _expire_claims(self, trial_id, identity):
        if not self._has_scope(identity, "service"):
            return _error(403, "board_scope_required", needed="service")
        overflow = self._scan_overflow(trial_id)
        if overflow is not None:
            return overflow
        posts = self.store.iter_posts(trial_id, limit=self.scan_limit)
        records, _counts = snapshot_module.classify_trial(posts)
        verdicts = self.store.verdicts(trial_id, limit=self.scan_limit)
        inactive = snapshot_module.inactive_claim_reasons(
            records, now=self._clock(), merge_records=verdicts)
        added = self.store.record_expirations(trial_id, inactive,
                                              now=self._clock())
        return _ok({"expired": added, "inactiveClaims": len(inactive)})

    def _scan_overflow(self, trial_id):
        """Explicit refusal when the trial outgrows the bounded lifecycle scan —
        a silently stale claim set is worse than a loud 503 (mentor M1 r1)."""
        totals = self.store.counts(trial_id)
        if totals["posts"] > self.scan_limit or totals["verdicts"] > self.scan_limit:
            return _error(503, "board_scan_limit_exceeded",
                          limit=self.scan_limit)
        return None

    # -- internal (non-HTTP) inputs ----------------------------------------------------

    def record_verdict(self, trial_id, *, branch, head_sha, result, at):
        """Merge Train intake (C2 producer); validates the logical-id surface."""
        for name, value in (("branch", branch), ("headSha", head_sha),
                            ("result", result), ("at", at)):
            if not isinstance(value, str) or not value.strip():
                raise ValueError("verdict field required: %s" % name)
        branch, head_sha, result, at = (branch.strip(), head_sha.strip(),
                                        result.strip(), at.strip())
        if result not in snapshot_module._MERGE_RESULTS:  # noqa: SLF001
            raise ValueError("verdict result unsupported: %s" % result)
        if not _BRANCH_RE.match(branch) or not _host_path_free(branch):
            raise ValueError("verdict branch invalid")
        if not _HEAD_RE.match(head_sha):
            raise ValueError("verdict head_sha invalid")
        if _CONTROL_RE.search(at) or not _host_path_free(at):
            raise ValueError("verdict at invalid")
        return self.store.record_verdict(trial_id, branch=branch,
                                         head_sha=head_sha,
                                         result=result, at=at)

    # -- helpers ------------------------------------------------------------------------

    @staticmethod
    def _param(params, name, default=None):
        values = params.get(name)
        if not values:
            return default
        return values[0]

    @staticmethod
    def _int_param(params, name, default, *, low=None, high=None):
        raw = BoardService._param(params, name)
        if raw is None or raw == "":
            return default
        try:
            value = int(raw)
        except (TypeError, ValueError):
            return None
        if isinstance(value, bool):
            return None
        if low is not None and value < low:
            return None
        if high is not None and value > high:
            return None
        return value

    @staticmethod
    def _wire_post(post):
        return {key: post[key] for key in (
            "trialId", "seq", "ref", "author", "title", "tags", "body",
            "bodyBytes", "createdAt") if key in post}

    @staticmethod
    def _wire_meta(post):
        return {key: post[key] for key in (
            "trialId", "seq", "ref", "author", "title", "tags", "bodyBytes",
            "createdAt") if key in post}


class _Handler(BaseHTTPRequestHandler):
    """Thin transport: read the request, delegate to BoardService, write JSON."""

    server_version = "SwarmRemoteBoard/1"
    protocol_version = "HTTP/1.1"

    @property
    def _service(self):
        return self.server.service  # type: ignore[attr-defined]

    def _dispatch(self, method):
        raw_length = self.headers.get("Content-Length")
        length = 0
        framing_error = None
        if raw_length is None:
            length = 0
        else:
            try:
                length = int(raw_length)
            except (TypeError, ValueError):
                framing_error = _error(400, "board_request_invalid",
                                       reason="bad_content_length")
            else:
                if length < 0:
                    framing_error = _error(400, "board_request_invalid",
                                           reason="bad_content_length")
                elif length > MAX_REQUEST_BYTES:
                    framing_error = _error(413, "board_request_too_large",
                                           limit=MAX_REQUEST_BYTES)
        if framing_error is not None:
            # The declared body is unreadable or absurd: answer and close —
            # never dispatch a request whose framing we could not honor.
            self.close_connection = True
            status, payload = framing_error
        else:
            body = self.rfile.read(length) if length else b""
            try:
                status, payload = self._service.handle(
                    method, self.path, "", self.headers, body)
            except Exception:  # noqa: BLE001 - a handler bug is a 500, not a drop
                status, payload = _error(500, "board_internal_error")
        encoded = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(encoded)))
        self.end_headers()
        if method != "HEAD":
            self.wfile.write(encoded)

    def do_GET(self):  # noqa: N802 - http.server naming
        self._dispatch("GET")

    def do_POST(self):  # noqa: N802 - http.server naming
        self._dispatch("POST")

    def log_message(self, *args):  # noqa: D102 - audit table is the log
        pass


def make_server(service, host="127.0.0.1", port=0):
    """A ThreadingHTTPServer bound to `host`:`port` (0 = ephemeral) serving `service`."""
    server = ThreadingHTTPServer((host, port), _Handler)
    server.service = service  # type: ignore[attr-defined]
    return server
