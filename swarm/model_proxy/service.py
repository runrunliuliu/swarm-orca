"""Central Model Proxy HTTP service (multi-host-scaling §3.4, issue #664 / C3a).

Request flow for a proxied model call:

1. **Authenticate** the Worker's `Authorization: Bearer <proxy token>` -> `(trialId, nodeId,
   slotId)`. The path trial must match. The Worker holds only this token.
2. **Exact endpoint binding.** Each provider maps to exactly one upstream model path
   (`anthropic -> /v1/messages`, `openai_chat -> /v1/chat/completions`,
   `openai_responses -> /v1/responses`). Any other path is refused — a Worker can never
   steer a credentialed request to an arbitrary endpoint on the upstream host.
3. **Atomic admission + budget.** One shared-store transaction re-checks the trial budget
   (at/over 100% -> `402 budget_exhausted`), bounds concurrent in-flight probes per account,
   and reserves RPM/TPM capacity. The request-based token reservation is reconciled to actual
   usage after the call.
4. **Dial** the whitelisted upstream injecting the real key (the Worker's bearer is dropped,
   redirects are refused). On `429` the account is cooled, the failed attempt is metered as
   unknown, and only a *same-tier* sibling is retried after re-admission (which re-checks the
   budget) — no thundering herd.
5. **Meter** the response. JSON is parsed whole; SSE is forwarded **live** through a
   boundary-safe `StreamRedactor` while an `SseMeter` tees it, persisting interim usage as
   counters appear (breaker timeliness) and the final record (same `usageId`) on completion.

`/v1/usage/{trial}` and `/v1/budget/{trial}` are read-only observability endpoints; the usage
one honours `?node=`/`?slot=` filters. Every wire payload carries only logical ids (§4.2).
"""

import json
import re
import urllib.error
import urllib.parse
import urllib.request
import uuid
import http.client

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from . import metering
from .budget import BudgetGuard

HEALTHZ_PATHS = ("/healthz", "/v1/healthz")
SCHEMA_VERSION = 1
MAX_REQUEST_BYTES = 8 << 20
DEFAULT_TIMEOUT = 60.0

_PROVIDER_ENDPOINTS = {
    "anthropic": "/v1/messages",
    "openai_chat": "/v1/chat/completions",
    "openai_responses": "/v1/responses",
}

_ROUTE_USAGE = re.compile(r"^/v1/usage/([^/]+)$")
_ROUTE_BUDGET = re.compile(r"^/v1/budget/([^/]+)$")
_ROUTE_PROXY = re.compile(r"^/v1/proxy/([a-z_]+)(/.*)$")
_TRIAL_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._~-]{0,63}$")


def _error(status, code, **details):
    return status, {"Content-Type": "application/json"}, _encode(
        {"ok": False, "error": code, "details": details})


def _ok(status, payload):
    merged = {"ok": True}
    merged.update(payload)
    return status, {"Content-Type": "application/json"}, _encode(merged)


def _encode(document):
    return json.dumps(document).encode("utf-8")


def _header(headers, name):
    wanted = name.lower()
    for key in (name, wanted, name.title()):
        value = headers.get(key) if hasattr(headers, "get") else None
        if value:
            return value
    return None


def _param(params, name):
    values = params.get(name)
    return values[0] if values else None


def _safe_content_type(upstream):
    content_type = (upstream.content_type or "").lower()
    if "event-stream" in content_type:
        return "text/event-stream"
    if "json" in content_type:
        return "application/json"
    return "text/plain"


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """A redirect would re-send the injected upstream key to an unnamed host — refuse it."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class _Upstream:
    def __init__(self, status, headers, stream):
        self.status = int(status)
        self.headers = {str(k).lower(): v for k, v in (headers or {}).items()}
        self.stream = stream
        self.content_type = self.headers.get("content-type") or ""

    @property
    def ok(self):
        return 200 <= self.status < 300

    def read_all(self):
        try:
            return self.stream.read()
        finally:
            self.close()

    def read1(self, size):
        reader = getattr(self.stream, "read1", None)
        return reader(size) if reader is not None else self.stream.read(size)

    def close(self):
        close = getattr(self.stream, "close", None)
        if close is not None:
            try:
                close()
            except OSError:
                pass


class ModelProxyService:
    """Transport-free request handling; `make_server` adds the stdlib HTTP shell."""

    def __init__(self, store, pool, *, budget=None, clock=None,
                 estimate_tokens=1, max_pool_retries=3, timeout=DEFAULT_TIMEOUT,
                 opener=None):
        self.store = store
        self.pool = pool
        self.budget = budget or BudgetGuard(store)
        self._clock = clock
        self.estimate_tokens = int(estimate_tokens)
        self.max_pool_retries = int(max_pool_retries)
        self.timeout = float(timeout)
        self._opener = opener or urllib.request.build_opener(_NoRedirect)

    # -- clock -------------------------------------------------------------------------

    def _now(self):
        if self._clock is not None:
            return self._clock()
        from datetime import datetime, timezone
        return datetime.now(timezone.utc)

    def _now_ms(self):
        return int(self._now().timestamp() * 1000)

    # -- dispatch ----------------------------------------------------------------------

    def handle(self, method, path, headers, body):
        """One request -> `(status, headers, body_bytes_or_iterator)`; never raises."""
        if path in HEALTHZ_PATHS and method == "GET":
            return _ok(200, {"service": "swarm-model-proxy",
                             "schemaVersion": SCHEMA_VERSION})
        try:
            parsed = urllib.parse.urlsplit(path)
            identity = self._authenticate(headers)
            if identity is None:
                return _error(401, "proxy_unauthorized")
            params = urllib.parse.parse_qs(parsed.query, keep_blank_values=True)
            return self._dispatch(method, parsed.path, params, headers, body, identity)
        except Exception:  # noqa: BLE001 - a handler bug is a 500, not a dropped request
            return _error(500, "proxy_internal_error")

    def _dispatch(self, method, route, params, headers, body, identity):
        usage_match = _ROUTE_USAGE.match(route)
        budget_match = _ROUTE_BUDGET.match(route)
        proxy_match = _ROUTE_PROXY.match(route)
        if usage_match and method == "GET":
            trial = usage_match.group(1)
            if not self._trial_ok(identity, trial):
                return _error(403, "proxy_trial_mismatch")
            node = self._filter_id(params, "node")
            slot = self._filter_id(params, "slot")
            if node is False or slot is False:
                return _error(400, "proxy_filter_invalid")
            return _ok(200, {"usage": self.store.aggregate(
                trial_id=trial, node_id=node or None, slot_id=slot or None)})
        if budget_match and method == "GET":
            trial = budget_match.group(1)
            if not self._trial_ok(identity, trial):
                return _error(403, "proxy_trial_mismatch")
            return _ok(200, {"budget": self.budget.state(trial)})
        if proxy_match and method == "POST":
            provider, rest = proxy_match.group(1), proxy_match.group(2)
            if provider not in self.pool.providers():
                return _error(403, "proxy_egress_denied", provider=provider)
            if rest != _PROVIDER_ENDPOINTS.get(provider):
                return _error(403, "proxy_egress_denied", endpoint=rest)
            return self._proxy(provider, rest, headers, body, identity)
        return _error(404, "proxy_route_unknown")

    def _authenticate(self, headers):
        header = _header(headers, "Authorization") or ""
        if not header.startswith("Bearer "):
            return None
        return self.store.resolve_token(header[len("Bearer "):].strip(),
                                        now=self._now())

    @staticmethod
    def _trial_ok(identity, trial):
        return isinstance(trial, str) and _TRIAL_RE.match(trial) \
            and identity.get("trialId") == trial

    @staticmethod
    def _filter_id(params, name):
        value = _param(params, name)
        if not value:
            return ""
        return value if _ID_RE.match(value) else False

    # -- proxying ----------------------------------------------------------------------

    def _proxy(self, provider, rest, headers, body, identity):
        trial, node, slot = (identity["trialId"], identity["nodeId"],
                             identity["slotId"])
        if self.budget.blocks(trial):
            return _error(402, "budget_exhausted")
        estimate = self._estimate(body)
        account = self.pool.admit(provider, tokens=estimate, now_ms=self._now_ms(),
                                  trial_id=trial)
        if isinstance(account, dict) and account.get("budgetExhausted"):
            return _error(402, "budget_exhausted")
        if account is None:
            self._record_unknown(provider, trial, node, slot)
            return _error(429, "proxy_pool_exhausted")
        attempt = 0
        while True:
            attempt_id = uuid.uuid4().hex
            try:
                upstream = self._dial(account, rest, headers, body)
            except OSError:  # URLError/TimeoutError: connection never established
                self.store.release_inflight(account.get("inflightId"))
                self._record_unknown(provider, trial, node, slot, request_id=attempt_id)
                return _error(502, "proxy_upstream_unreachable")
            if upstream.status == 429:
                raw = self._read_body(upstream)
                self.pool.cool_down(account, self._now_ms())
                self.store.release_inflight(account.get("inflightId"))
                # A 429 body may itself carry usage (some providers report it on errors);
                # meter what was observed rather than a blind unknown.
                record = metering.parse_json(provider, self._json_or_none(raw),
                                             request_id=attempt_id, success=False)
                self._record(record, trial, node, slot)
                sibling = None
                if attempt < self.max_pool_retries:
                    sibling = self.pool.admit(provider, tokens=estimate,
                                              now_ms=self._now_ms(), trial_id=trial,
                                              tier=account.get("tier"))
                if isinstance(sibling, dict) and sibling.get("budgetExhausted"):
                    return _error(402, "budget_exhausted")
                if sibling is None:
                    return _error(429, "proxy_pool_exhausted")
                account = sibling
                attempt += 1
                continue
            return self._forward(upstream, account, provider, trial, node, slot,
                                 attempt_id)

    @staticmethod
    def _read_body(upstream):
        """Read a response body, tolerating a truncated frame; b"" on a read failure."""
        try:
            return upstream.read_all()
        except (OSError, http.client.HTTPException):
            return b""

    def _forward(self, upstream, account, provider, trial, node, slot, attempt_id):
        if "text/event-stream" in upstream.content_type.lower():
            stream = self._stream(upstream, account, provider, trial, node, slot,
                                  attempt_id)
            return (upstream.status,
                    {"Content-Type": "text/event-stream", "Connection": "close"}, stream)
        try:
            raw = upstream.read_all()
        except (OSError, http.client.HTTPException):
            # Truncated Content-Length / timeout mid-body: release capacity now (not at TTL)
            # and still meter the failed attempt as unknown.
            self.store.release_inflight(account.get("inflightId"))
            self._record_unknown(provider, trial, node, slot, request_id=attempt_id)
            return _error(502, "proxy_upstream_interrupted")
        self.store.release_inflight(account.get("inflightId"))
        parsed = self._json_or_none(raw)
        record = metering.parse_json(provider, parsed, request_id=attempt_id,
                                     success=upstream.ok)
        self._record(record, trial, node, slot)
        self.store.reconcile_admission(account.get("sampleId"),
                                       record.get("totalTokens"))
        return (upstream.status, {"Content-Type": _safe_content_type(upstream)},
                metering.redact(raw, self.pool.secrets()))

    def _dial(self, account, rest, headers, body):
        url = account["baseUrl"] + rest
        out = {}
        for name in ("Content-Type", "Accept", "anthropic-version", "anthropic-beta"):
            value = _header(headers, name)
            if value:
                out[name] = value
        if account["provider"] == "anthropic":
            out["x-api-key"] = account["apiKey"]
            out.setdefault("anthropic-version", "2023-06-01")
        else:
            out["Authorization"] = "Bearer " + account["apiKey"]
        out.setdefault("Content-Type", "application/json")
        request = urllib.request.Request(url, data=body or b"", method="POST",
                                         headers=out)
        try:
            response = self._opener.open(request, timeout=self.timeout)
            return _Upstream(getattr(response, "status", None) or response.getcode(),
                             dict(response.headers), response)
        except urllib.error.HTTPError as error:
            return _Upstream(error.code, dict(error.headers or {}), error)

    def _stream(self, upstream, account, provider, trial, node, slot, attempt_id):
        """Forward bytes live; persist interim usage as counters appear, final on end."""
        meter = metering.SseMeter(provider, request_id=attempt_id)
        redactor = metering.StreamRedactor(self.pool.secrets())
        last_total = None
        try:
            while True:
                try:
                    chunk = upstream.read1(65_536)
                except (OSError, http.client.HTTPException):
                    break  # truncated/timed-out stream: keep what was metered so far
                if not chunk:
                    break
                meter.feed(chunk)
                output = redactor.feed(chunk)
                if output:
                    yield output
                observed = meter.observed_total()
                if observed is not None and observed != last_total:
                    last_total = observed
                    self._record(meter.record(success=upstream.ok), trial, node, slot)
            tail = redactor.flush()
            if tail:
                yield tail
        finally:
            upstream.close()
            self.store.release_inflight(account.get("inflightId"))
            final = meter.record(success=upstream.ok)
            self._record(final, trial, node, slot)
            self.store.reconcile_admission(account.get("sampleId"),
                                           final.get("totalTokens"))

    def _record(self, record, trial, node, slot):
        result = self.store.record_usage(record, trial_id=trial, node_id=node,
                                         slot_id=slot, now=self._now())
        self.budget.after_usage(trial, result)
        return result

    def _record_unknown(self, provider, trial, node, slot, *, request_id=None):
        record = metering.parse_json(provider, None,
                                     request_id=request_id or uuid.uuid4().hex,
                                     success=False)
        self._record(record, trial, node, slot)

    def _estimate(self, body):
        by_bytes = max(1, len(body) // 4) if body else 1
        return max(self.estimate_tokens, by_bytes)

    @staticmethod
    def _json_or_none(raw):
        try:
            document = json.loads(raw.decode("utf-8")) if raw else None
        except (UnicodeDecodeError, ValueError):
            return None
        return document if isinstance(document, dict) else None


class _Handler(BaseHTTPRequestHandler):
    server_version = "SwarmModelProxy/1"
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
                framing_error = _error(400, "proxy_request_invalid",
                                       reason="bad_content_length")
            else:
                if length < 0:
                    framing_error = _error(400, "proxy_request_invalid",
                                           reason="bad_content_length")
                elif length > MAX_REQUEST_BYTES:
                    framing_error = _error(413, "proxy_request_too_large",
                                           limit=MAX_REQUEST_BYTES)
        if framing_error is not None:
            self.close_connection = True
            status, headers, payload = framing_error
        else:
            body = self.rfile.read(length) if length else b""
            status, headers, payload = self._service.handle(
                method, self.path, self.headers, body)
        self.send_response(status)
        for name, value in headers.items():
            self.send_header(name, value)
        streaming = not isinstance(payload, (bytes, bytearray))
        if streaming:
            self.send_header("Connection", "close")
            self.close_connection = True
        else:
            self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        if method == "HEAD":
            return
        if streaming:
            try:
                for chunk in payload:
                    if chunk:
                        self.wfile.write(chunk)
                        self.wfile.flush()
            except OSError:
                pass
            finally:
                close = getattr(payload, "close", None)
                if close is not None:
                    close()
        else:
            self.wfile.write(payload)

    def do_GET(self):  # noqa: N802 - http.server naming
        self._dispatch("GET")

    def do_POST(self):  # noqa: N802 - http.server naming
        self._dispatch("POST")

    def log_message(self, *args):  # noqa: D102 - nothing to log here
        pass


def make_server(service, host="127.0.0.1", port=0):
    server = ThreadingHTTPServer((host, port), _Handler)
    server.service = service  # type: ignore[attr-defined]
    return server
