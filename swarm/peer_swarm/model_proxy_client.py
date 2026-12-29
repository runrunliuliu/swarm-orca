"""Worker-facing Model Proxy client (multi-host-scaling §3.4/§4.2, issue #664 / C3a).

In a cluster the Worker never holds an upstream key: it holds a short-lived Proxy Token
(`read_proxy_token`, a 0600 file) and the proxy endpoint from `cluster.modelProxyUrl`. The
Worker talks to the proxy with that bearer token; the proxy injects the real upstream key.

`proxy_url`/`proxy_configured` are the single decision point for "is this node proxied?" — a
plan with no `cluster.modelProxyUrl` yields `None`/`False`, so single-machine direct calls and
local `quota-routing` are untouched (zero-regression).
"""

import json
import os
import stat
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

from .errors import refuse

DEFAULT_TIMEOUT = 60.0
ENV_ENDPOINT = "SWARM_PROXY_ENDPOINT"
ENV_TOKEN_FILE = "SWARM_PROXY_TOKEN_FILE"


def proxy_url(plan):
    """The center proxy URL when this plan opts into it, else None.

    Only an enabled `cluster` with a non-empty `modelProxyUrl` routes model traffic to the
    proxy; an absent `cluster` (single machine) or a control-plane-only cluster returns None.
    """
    cluster = plan.get("cluster") if isinstance(plan, dict) else None
    if not isinstance(cluster, dict) or cluster.get("enabled") is not True:
        return None
    url = cluster.get("modelProxyUrl")
    return url if isinstance(url, str) and url.strip() else None


def proxy_configured(plan):
    return proxy_url(plan) is not None


def proxy_env(plan, token_file):
    """The Worker environment for the proxy, or `{}` for single-machine (no injection)."""
    url = proxy_url(plan)
    if url is None:
        return {}
    return {ENV_ENDPOINT: url.strip().rstrip("/"), ENV_TOKEN_FILE: str(token_file)}


def read_proxy_token(path):
    """Read a Proxy Token from its pinned file; return the secret once.

    Same boundary as the Board token: a regular file owned by this uid, never group- or
    world-readable, never empty. The Worker holds this token; it is never an upstream key.
    """
    target = Path(path)
    try:
        info = target.stat()
    except OSError:
        refuse("proxy_token_invalid", field="tokenFile", reason="token_unreadable",
               path=str(target))
    if not target.is_file() or info.st_uid != os.getuid():
        refuse("proxy_token_invalid", field="tokenFile",
               reason="token_must_be_owned_regular_file")
    if stat.S_IMODE(info.st_mode) & 0o077:
        refuse("proxy_token_invalid", field="tokenFile",
               reason="token_must_not_be_group_or_world_readable")
    raw = target.read_bytes().strip()
    if not raw:
        refuse("proxy_token_invalid", field="tokenFile", reason="token_empty")
    try:
        return raw.decode("utf-8")
    except UnicodeDecodeError:
        refuse("proxy_token_invalid", field="tokenFile", reason="token_not_utf8")


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class _ErrorResponse:
    """A 4xx/5xx as a readable body, so an `ok:false` JSON is handled uniformly."""

    def __init__(self, error):
        self.status = error.code
        self._error = error

    def read(self, *args):
        return self._error.read(*args)

    def close(self):
        try:
            self._error.close()
        except OSError:
            pass


class ProxyClient:
    """One proxy endpoint + one Proxy Token; JSON in, JSON out (streams stay open)."""

    def __init__(self, endpoint, token, *, timeout=DEFAULT_TIMEOUT, opener=None):
        if not isinstance(endpoint, str) or not endpoint.strip():
            refuse("proxy_endpoint_invalid", reason="endpoint_required")
        endpoint = endpoint.strip().rstrip("/")
        if not endpoint.startswith(("https://", "http://")):
            refuse("proxy_endpoint_invalid", reason="http_url_required")
        if not isinstance(token, str) or not token.strip():
            refuse("proxy_token_invalid", reason="token_empty")
        self.endpoint = endpoint
        # The design's `cluster.modelProxyUrl` may already end in `/v1` (e.g.
        # `https://proxy.internal/v1`); our routes are `/v1/...`, so strip the suffix to a
        # root and re-add it consistently instead of producing `/v1/v1/...`.
        self._base = endpoint[:-3] if endpoint.endswith("/v1") else endpoint
        self._token = token.strip()
        self._timeout = float(timeout)
        self._opener = opener or urllib.request.build_opener(_NoRedirect)

    def _url(self, path):
        return self._base + path

    def _open(self, method, path, *, payload=None):
        headers = {"Authorization": "Bearer " + self._token,
                   "Accept": "application/json, text/event-stream"}
        data = None
        if payload is not None:
            data = json.dumps(payload).encode("utf-8")
            headers["Content-Type"] = "application/json"
        request = urllib.request.Request(self._url(path), data=data, method=method,
                                         headers=headers)
        try:
            return self._opener.open(request, timeout=self._timeout)
        except urllib.error.HTTPError as error:
            return _ErrorResponse(error)

    def _json(self, method, path):
        response = self._open(method, path)
        try:
            raw = response.read()
        finally:
            response.close()
        try:
            document = json.loads(raw.decode("utf-8")) if raw else {}
        except (UnicodeDecodeError, ValueError):
            refuse("proxy_malformed_response", reason="response_not_json")
        if not isinstance(document, dict):
            refuse("proxy_malformed_response", reason="response_not_object")
        if document.get("ok") is False:
            refuse("proxy_refused", error=document.get("error"),
                   details=document.get("details") or {})
        return document

    def healthz(self):
        document = self._json("GET", "/healthz")
        if document.get("ok") is not True:
            refuse("proxy_unreachable", reason="healthz_not_ok")
        return True

    def usage(self, trial_id, *, node_id=None, slot_id=None):
        query = []
        if node_id:
            query.append(("node", node_id))
        if slot_id:
            query.append(("slot", slot_id))
        path = "/v1/usage/" + urllib.parse.quote(trial_id, safe="")
        if query:
            path += "?" + urllib.parse.urlencode(query)
        return self._json("GET", path).get("usage")

    def budget(self, trial_id):
        path = "/v1/budget/" + urllib.parse.quote(trial_id, safe="")
        return self._json("GET", path).get("budget")

    def proxy(self, provider, path, payload):
        """One non-streaming model call; returns the parsed JSON body or raises."""
        response = self._open(
            "POST", "/v1/proxy/%s%s" % (provider, path), payload=payload)
        try:
            raw = response.read()
        finally:
            response.close()
        try:
            return json.loads(raw.decode("utf-8")) if raw else {}
        except (UnicodeDecodeError, ValueError):
            return {"raw": raw.decode("utf-8", "replace")}

    def open_stream(self, provider, path, payload):
        """Open a live SSE call; iterate `readline()` and close when done.

        The returned response is the raw upstream-mirroring stream: bytes are yielded as the
        proxy forwards them, so the first event can arrive before the upstream finishes.
        """
        return self._open("POST", "/v1/proxy/%s%s" % (provider, path),
                          payload=payload)
