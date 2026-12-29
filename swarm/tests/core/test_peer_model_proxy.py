"""D-level offline tests for the central Model Proxy (issue #664 / C3a, §3.4/§4).

Every test runs against a local mock upstream and a real in-process SQLite store, so no
network leaves the box. The acceptance surface from the issue is pinned here:

1. Normal JSON and SSE calls, interrupted streams and failed calls are all metered by
   `usage_id` (deduped, partial -> final collapsed), a failed call with no observed counter is
   `unknown` (NULL), the `tester` slot is metered like any slot, and a Worker's request never
   exposes a real upstream key.
2. A concurrent 429 pool cools the account and switches to the same-tier sibling without a
   thundering herd; the retry re-checks the budget first.
3. Cumulative usage crossing 70% / 90% / 100% flips the warning snapshot once each; at 100%
   every new request is `402 budget_exhausted` and nothing is forwarded.
4. A plan without `cluster.modelProxyUrl` is not proxied (single-machine zero regression),
   and the real plan loader still refuses a proxy without `disableLocalQuotaRouting`.

Plus the §4.2 executor-agnostic gate on every wire payload the service emits.
"""

import json
import stat
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import model_proxy_server as server_entry
from model_proxy import budget as budget_module
from model_proxy import metering
from model_proxy import pool as pool_module
from model_proxy import service as service_module
from model_proxy import store as store_module
from peer_swarm import center_contract
from peer_swarm import model_proxy_client
from peer_swarm import plan as plan_module
from peer_swarm.errors import Refusal

from core.test_peer_multi_host_contract import v2_document

TRIAL = "trial-c3a"
HEALTHY = {"id": "msg_ok", "model": "claude-test",
           "usage": {"input_tokens": 10, "output_tokens": 5,
                     "cache_read_input_tokens": 2}}


# --- mock upstream ------------------------------------------------------------------


class _MockUpstream(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):  # noqa: D102
        pass

    def do_POST(self):  # noqa: N802
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length) if length else b""
        parts = self.path.split("/", 2)
        account = parts[1] if len(parts) > 1 else ""
        suffix = "/" + (parts[2] if len(parts) > 2 else "")
        with self.server.lock:  # type: ignore[attr-defined]
            self.server.calls.append({  # type: ignore[attr-defined]
                "account": account, "path": suffix,
                "headers": {k.lower(): v for k, v in self.headers.items()},
                "body": body})
        behavior = self.server.behavior.get(account) or self.server.default  # type: ignore[attr-defined]
        self._respond(behavior)

    def _respond(self, behavior):
        received = behavior.get("received_event")
        if received is not None:
            received.set()
        release = behavior.get("release_event")
        if release is not None:
            release.wait(5)
        kind = behavior.get("kind", "json")
        status = behavior.get("status", 200)
        if kind == "json":
            payload = json.dumps(behavior["json"]).encode("utf-8")
            self._send(status, payload, "application/json")
        elif kind == "raw":
            self._send(status, behavior.get("body", b""),
                       behavior.get("content_type", "text/plain"))
        elif kind == "truncated":
            # Declare more bytes than sent, then close: read() raises IncompleteRead.
            payload = behavior.get("body", b"partial")
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(behavior.get("declared", 100)))
            self.send_header("Connection", "close")
            self.close_connection = True
            self.end_headers()
            self.wfile.write(payload)
        elif kind == "redirect":
            self.send_response(status)
            self.send_header("Location", behavior["location"])
            self.send_header("Content-Length", "0")
            self.send_header("Connection", "close")
            self.close_connection = True
            self.end_headers()
        elif kind == "sse":
            self.send_response(status)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-cache")
            self.send_header("Connection", "close")
            self.close_connection = True
            self.end_headers()
            frames = behavior.get("frames") or []
            pause_at = behavior.get("pause_at")
            paused = behavior.get("paused_event")
            frame_release = behavior.get("frame_release")
            for index, frame in enumerate(frames):
                self.wfile.write(frame)
                self.wfile.flush()
                if pause_at is not None and index == pause_at:
                    if paused is not None:
                        paused.set()
                    if frame_release is not None:
                        frame_release.wait(5)

    def _send(self, status, payload, content_type):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("Connection", "close")
        self.close_connection = True
        self.end_headers()
        self.wfile.write(payload)


def _start_upstream():
    server = ThreadingHTTPServer(("127.0.0.1", 0), _MockUpstream)
    server.lock = threading.Lock()
    server.calls = []
    server.behavior = {}
    server.default = {"kind": "json", "status": 200, "json": dict(HEALTHY)}
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    base = "http://127.0.0.1:%d" % server.server_address[1]
    return server, base


def _accounts(base, *, a_limit=None, b_limit=None, a_tpm=None, b_tpm=None,
              max_concurrent=None):
    def account(account_id, provider, key, **limits):
        entry = {"accountId": account_id, "provider": provider, "tier": 0,
                 "baseUrl": base + "/" + account_id, "apiKey": key,
                 "rpmLimit": limits.get("rpm"), "tpmLimit": limits.get("tpm"),
                 "maxConcurrent": max_concurrent}
        return entry
    return [
        account("acct-a", "anthropic", "sk-REAL-A", rpm=a_limit, tpm=a_tpm),
        account("acct-b", "anthropic", "sk-REAL-B", rpm=b_limit, tpm=b_tpm),
        account("acct-oai", "openai_chat", "sk-OAI"),
        account("acct-resp", "openai_responses", "sk-RESP"),
    ]


# --- metering -----------------------------------------------------------------------


class MeteringTest(unittest.TestCase):
    def test_parse_json_anthropic_counts_cache(self):
        record = metering.parse_json("anthropic", HEALTHY, request_id="r")
        self.assertEqual(record["usageId"], "msg_ok")
        self.assertEqual(record["inputTokens"], 10)
        self.assertEqual(record["outputTokens"], 5)
        self.assertEqual(record["cacheReadTokens"], 2)
        self.assertEqual(record["totalTokens"], 17)
        self.assertTrue(record["complete"])

    def test_parse_json_openai_chat_uses_total(self):
        payload = {"id": "chatcmpl-1", "model": "gpt", "usage": {
            "prompt_tokens": 8, "completion_tokens": 4, "total_tokens": 12,
            "prompt_tokens_details": {"cached_tokens": 3}}}
        record = metering.parse_json("openai_chat", payload, request_id="r")
        self.assertEqual(record["totalTokens"], 12)
        self.assertEqual(record["cacheReadTokens"], 3)

    def test_parse_json_openai_responses(self):
        payload = {"id": "resp_1", "model": "gpt", "usage": {
            "input_tokens": 6, "output_tokens": 2, "total_tokens": 8,
            "input_tokens_details": {"cached_tokens": 1}}}
        record = metering.parse_json("openai_responses", payload, request_id="r")
        self.assertEqual(record["totalTokens"], 8)
        self.assertEqual(record["usageId"], "resp_1")

    def test_failed_call_without_usage_is_unknown_not_zero(self):
        record = metering.parse_json("anthropic", None, request_id="req-9",
                                     success=False)
        self.assertIsNone(record["totalTokens"])
        self.assertFalse(record["success"])
        self.assertEqual(record["usageId"], "req:req-9")

    def test_sse_anthropic_partial_then_final_collapses(self):
        meter = metering.SseMeter("anthropic", request_id="r")
        meter.feed(b'event: message_start\ndata: {"type":"message_start","message":'
                   b'{"id":"msg_s","model":"claude","usage":{"input_tokens":7}}}\n\n')
        meter.feed(b'event: message_delta\ndata: {"type":"message_delta",'
                   b'"usage":{"output_tokens":2}}\n\n')
        partial = meter.record()
        self.assertEqual(partial["usageId"], "msg_s")
        self.assertFalse(partial["complete"])
        meter.feed(b'event: message_delta\ndata: {"type":"message_delta",'
                   b'"usage":{"output_tokens":9}}\n\n')
        meter.feed(b'event: message_stop\ndata: {"type":"message_stop"}\n\n')
        final = meter.record()
        self.assertEqual(final["usageId"], "msg_s")
        self.assertEqual(final["totalTokens"], 16)
        self.assertTrue(final["complete"])

    def test_sse_openai_chat_done(self):
        meter = metering.SseMeter("openai_chat", request_id="r")
        meter.feed(b'data: {"id":"chatcmpl-2","model":"gpt","choices":[]}\n\n')
        meter.feed(b'data: {"id":"chatcmpl-2","usage":{"prompt_tokens":3,'
                   b'"completion_tokens":4,"total_tokens":7}}\n\n')
        meter.feed(b'data: [DONE]\n\n')
        record = meter.record()
        self.assertEqual(record["usageId"], "chatcmpl-2")
        self.assertEqual(record["totalTokens"], 7)
        self.assertTrue(record["complete"])

    def test_sse_responses_completed(self):
        meter = metering.SseMeter("openai_responses", request_id="r")
        meter.feed(b'event: response.completed\ndata: {"type":"response.completed",'
                   b'"response":{"id":"resp_2","model":"gpt","usage":{"input_tokens":5,'
                   b'"output_tokens":1,"total_tokens":6}}}\n\n')
        record = meter.record()
        self.assertEqual(record["totalTokens"], 6)
        self.assertTrue(record["complete"])

    def test_sse_interrupted_stream_keeps_partial_not_complete(self):
        meter = metering.SseMeter("anthropic", request_id="r")
        meter.feed(b'event: message_start\ndata: {"type":"message_start","message":'
                   b'{"id":"msg_i","model":"claude","usage":{"input_tokens":4}}}\n\n')
        meter.feed(b'event: message_delta\ndata: {"type":"message_delta",'
                   b'"usage":{"output_tokens":3}}\n\n')
        record = meter.record()  # upstream cut before message_stop
        self.assertEqual(record["totalTokens"], 7)
        self.assertFalse(record["complete"])

    def test_redact_removes_secret(self):
        body = b'bad key sk-REAL-A rejected'
        self.assertEqual(metering.redact(body, {"sk-REAL-A"}),
                         b"bad key [redacted] rejected")

    def test_openai_cache_is_subset_not_double_counted(self):
        payload = {"id": "chatcmpl-2", "usage": {
            "prompt_tokens": 10, "completion_tokens": 5,
            "prompt_tokens_details": {"cached_tokens": 4}}}  # no total_tokens
        record = metering.parse_json("openai_chat", payload, request_id="r")
        self.assertEqual(record["totalTokens"], 15)  # 10 + 5, cached not added

    def test_sse_crlf_frames(self):
        meter = metering.SseMeter("anthropic", request_id="r")
        meter.feed(b'event: message_start\r\ndata: {"type":"message_start",'
                   b'"message":{"id":"msg_crlf","usage":{"input_tokens":3}}}\r\n\r\n')
        meter.feed(b'event: message_stop\r\ndata: {"type":"message_stop"}\r\n\r\n')
        record = meter.record()
        self.assertEqual(record["usageId"], "msg_crlf")
        self.assertEqual(record["totalTokens"], 3)
        self.assertTrue(record["complete"])

    def test_sse_responses_incomplete_keeps_usage(self):
        meter = metering.SseMeter("openai_responses", request_id="r")
        meter.feed(b'event: response.incomplete\ndata: {"type":"response.incomplete",'
                   b'"response":{"id":"resp_i","usage":{"input_tokens":5,'
                   b'"output_tokens":2,"total_tokens":7}}}\n\n')
        record = meter.record()
        self.assertEqual(record["totalTokens"], 7)
        self.assertFalse(record["complete"])

    def test_stream_redactor_split_secret_and_unicode(self):
        full = "café sk-SECRET naïve".encode("utf-8")
        chunks = [full[index:index + 3] for index in range(0, len(full), 3)]
        redactor = metering.StreamRedactor({"sk-SECRET"})
        output = b"".join(redactor.feed(chunk) for chunk in chunks) + redactor.flush()
        self.assertNotIn(b"sk-SECRET", output)
        self.assertIn("café [redacted] naïve".encode("utf-8"), output)

    def test_stream_redactor_overlapping_and_repeated_keys(self):
        # "abcab" is self-overlapping: naive tail-holding emits "abc" then flush "ab" — leak.
        full = b"xabcabYabcabZ"
        chunks = [full[index:index + 3] for index in range(0, len(full), 3)]
        redactor = metering.StreamRedactor({"abcab"})
        output = b"".join(redactor.feed(chunk) for chunk in chunks) + redactor.flush()
        self.assertNotIn(b"abcab", output)
        self.assertEqual(output, b"x[redacted]Y[redacted]Z")


# --- store --------------------------------------------------------------------------


class StoreTest(unittest.TestCase):
    def setUp(self):
        self.store = store_module.open_sqlite(":memory:")
        self.addCleanup(self.store.close)

    def record(self, usage_id, total, *, trial=TRIAL, node="n1", slot="s1"):
        record = {"usageId": usage_id, "provider": "anthropic", "model": "m",
                  "inputTokens": total, "outputTokens": None,
                  "cacheReadTokens": None, "cacheWriteTokens": None,
                  "totalTokens": total, "complete": True, "success": True}
        return self.store.record_usage(record, trial_id=trial, node_id=node,
                                       slot_id=slot)

    def test_dedupe_upsert_max(self):
        self.record("msg_1", 10)
        result = self.record("msg_1", 25)
        self.assertTrue(result["duplicate"])
        self.assertEqual(self.store.aggregate(trial_id=TRIAL)["totalTokens"], 25)

    def test_unknown_not_counted(self):
        record = metering.parse_json("anthropic", None, request_id="x", success=False)
        self.store.record_usage(record, trial_id=TRIAL, node_id="n1", slot_id="s1")
        aggregate = self.store.aggregate(trial_id=TRIAL)
        self.assertEqual(aggregate["totalTokens"], 0)
        self.assertEqual(aggregate["unknownRows"], 1)

    def test_trial_and_scope_isolation(self):
        self.record("a1", 5, trial="trial-a", node="n1", slot="s1")
        self.record("b1", 7, trial="trial-b", node="n2", slot="s2")
        self.assertEqual(self.store.aggregate(trial_id="trial-a")["totalTokens"], 5)
        self.assertEqual(self.store.aggregate(trial_id="trial-b")["totalTokens"], 7)
        self.assertEqual(self.store.aggregate(trial_id="trial-a", slot_id="s2")["rows"], 0)

    def test_tester_slot_is_metered(self):
        self.record("t1", 4, slot="tester")
        self.assertEqual(self.store.aggregate(trial_id=TRIAL, slot_id="tester")["totalTokens"], 4)

    def test_budget_thresholds_flip_once(self):
        self.store.ensure_budget(TRIAL, 100)
        self.assertEqual(self.record("u1", 69)["newlyWarned"], [])
        self.assertEqual(self.record("u2", 2)["newlyWarned"], ["warn_70"])
        self.assertEqual(self.record("u3", 20)["newlyWarned"], ["warn_90"])
        self.assertEqual(self.record("u4", 10)["newlyWarned"], ["exhausted"])
        # A later call does not re-announce a crossing already taken.
        self.assertEqual(self.record("u5", 1)["newlyWarned"], [])

    def test_token_expiry(self):
        from datetime import datetime, timedelta, timezone
        now = datetime(2026, 12, 29, 12, 0, tzinfo=timezone.utc)
        raw = self.store.mint_token(TRIAL, node_id="n1", slot_id="s1", ttl_seconds=60,
                                    now=now)
        self.assertIsNotNone(self.store.resolve_token(raw, now=now))
        self.assertIsNone(self.store.resolve_token(
            raw, now=now + timedelta(seconds=61)))

    def test_revoked_token_rejected(self):
        raw = self.store.mint_token(TRIAL, node_id="n1", slot_id="s1")
        self.assertIsNotNone(self.store.resolve_token(raw))
        self.assertTrue(self.store.revoke_token(raw))
        self.assertIsNone(self.store.resolve_token(raw))

    def test_admit_cools_and_switches_sibling(self):
        candidates = [{"accountId": "acct-a", "tier": 0},
                      {"accountId": "acct-b", "tier": 0}]
        first = self.store.admit(candidates, tokens=1, now_ms=1000)
        self.assertEqual(first["accountId"], "acct-a")
        self.store.mark_cooldown("acct-a", 10_000)
        second = self.store.admit(candidates, tokens=1, now_ms=2000)
        self.assertEqual(second["accountId"], "acct-b")

    def test_rpm_window_bounds(self):
        candidates = [{"accountId": "acct-a", "tier": 0, "rpmLimit": 2}]
        self.assertIsNotNone(self.store.admit(candidates, tokens=1, now_ms=1000))
        self.assertIsNotNone(self.store.admit(candidates, tokens=1, now_ms=1100))
        self.assertIsNone(self.store.admit(candidates, tokens=1, now_ms=1200))
        # After the window passes, capacity returns.
        self.assertIsNotNone(self.store.admit(candidates, tokens=1, now_ms=70_000))

    def test_ownership_conflict_does_not_move_row(self):
        self.record("msg_x", 10, node="n1", slot="s1")
        result = self.record("msg_x", 99, node="n2", slot="s2")
        self.assertTrue(result["ownershipConflict"])
        self.assertEqual(self.store.aggregate(trial_id=TRIAL)["totalTokens"], 10)

    def test_budget_checked_inside_admit(self):
        self.store.ensure_budget(TRIAL, 5)
        self.record("u", 5)
        result = self.store.admit([{"accountId": "acct-a", "tier": 0}], tokens=1,
                                  now_ms=1000, trial_id=TRIAL)
        self.assertEqual(result, {"budgetExhausted": True})

    def test_inflight_cap_bounds_concurrency(self):
        candidates = [{"accountId": "acct-a", "tier": 0, "maxConcurrent": 1}]
        first = self.store.admit(candidates, tokens=1, now_ms=1000)
        self.assertEqual(first["accountId"], "acct-a")
        self.assertIsNone(self.store.admit(candidates, tokens=1, now_ms=1000))
        self.store.release_inflight(first["inflightId"])
        self.assertEqual(
            self.store.admit(candidates, tokens=1, now_ms=1000)["accountId"], "acct-a")

    def test_reconcile_admission_frees_tpm(self):
        candidates = [{"accountId": "acct-a", "tier": 0, "tpmLimit": 100}]
        first = self.store.admit(candidates, tokens=90, now_ms=1000)
        self.assertEqual(first["accountId"], "acct-a")
        self.store.release_inflight(first["inflightId"])
        self.assertIsNone(self.store.admit(candidates, tokens=90, now_ms=1000))
        self.store.reconcile_admission(first["sampleId"], 5)  # actual was small
        self.assertIsNotNone(self.store.admit(candidates, tokens=90, now_ms=1000))

    def test_tpm_shared_across_independent_connections(self):
        with tempfile.TemporaryDirectory() as temp:
            db = Path(temp) / "shared.sqlite3"
            first = store_module.open_sqlite(db)
            second = store_module.open_sqlite(db)
            try:
                candidates = [{"accountId": "acct-a", "tier": 0, "tpmLimit": 100}]
                one = first.admit(candidates, tokens=40, now_ms=1000)
                self.assertIsNotNone(one)
                first.release_inflight(one["inflightId"])
                two = second.admit(candidates, tokens=40, now_ms=1000)
                self.assertIsNotNone(two)
                second.release_inflight(two["inflightId"])
                self.assertIsNone(first.admit(candidates, tokens=40, now_ms=1000))
            finally:
                first.close()
                second.close()

    def test_default_probe_limit_applied(self):
        pool = pool_module.UpstreamPool(
            [{"accountId": "acct-a", "provider": "anthropic",
              "baseUrl": "https://up.example.com", "apiKey": "k"}], self.store)
        self.assertEqual(pool.candidates("anthropic")[0]["maxConcurrent"],
                         pool_module.DEFAULT_MAX_CONCURRENT)
        for _ in range(pool_module.DEFAULT_MAX_CONCURRENT):
            self.assertIsNotNone(pool.admit("anthropic", tokens=1, now_ms=1000))
        self.assertIsNone(pool.admit("anthropic", tokens=1, now_ms=1000))


# --- budget guard -------------------------------------------------------------------


class BudgetGuardTest(unittest.TestCase):
    def setUp(self):
        self.store = store_module.open_sqlite(":memory:")
        self.addCleanup(self.store.close)
        self.calls = []
        self.guard = budget_module.BudgetGuard(
            self.store, on_exhausted=lambda trial, state: self.calls.append(trial))

    def _record(self, total):
        record = {"usageId": "u%d" % total, "provider": "anthropic", "model": "m",
                  "inputTokens": total, "outputTokens": None, "cacheReadTokens": None,
                  "cacheWriteTokens": None, "totalTokens": total, "complete": True,
                  "success": True}
        result = self.store.record_usage(record, trial_id=TRIAL, node_id="n1",
                                        slot_id="s1")
        self.guard.after_usage(TRIAL, result)

    def test_blocks_at_limit_and_notifies_once(self):
        self.guard.ensure(TRIAL, 100)
        self.assertFalse(self.guard.blocks(TRIAL))
        self._record(100)
        self.assertTrue(self.guard.blocks(TRIAL))
        self._record(5)
        self.assertEqual(self.calls, [TRIAL])


# --- end to end: service + mock upstream --------------------------------------------


class ProxyE2ETest(unittest.TestCase):
    def setUp(self):
        self.upstream, self.base = _start_upstream()
        self.addCleanup(self.upstream.shutdown)
        self.addCleanup(self.upstream.server_close)
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.db = Path(self.temp.name) / "proxy.sqlite3"
        self.store = store_module.open_sqlite(self.db)
        self.addCleanup(self.store.close)
        self.pool = pool_module.UpstreamPool(_accounts(self.base), self.store,
                                             cooldown_ms=60_000)
        self.guard = budget_module.BudgetGuard(self.store)
        self.service = service_module.ModelProxyService(self.store, self.pool,
                                                        budget=self.guard)
        self.server = service_module.make_server(self.service, "127.0.0.1", 0)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.addCleanup(self.server.shutdown)
        self.addCleanup(self.server.server_close)
        self.endpoint = "http://127.0.0.1:%d" % self.server.server_address[1]
        self.token = self.store.mint_token(TRIAL, node_id="node-1", slot_id="slot-0")
        self.client = model_proxy_client.ProxyClient(self.endpoint, self.token)

    def auth(self):
        return {"Authorization": "Bearer " + self.token,
                "Content-Type": "application/json"}

    def body(self, **extra):
        document = {"model": "claude-test", "stream": False}
        document.update(extra)
        return json.dumps(document).encode("utf-8")

    def test_healthz(self):
        self.assertTrue(self.client.healthz())

    def _wait_rows(self):
        deadline = time.time() + 5
        while time.time() < deadline and self.store.aggregate(trial_id=TRIAL)["rows"] == 0:
            time.sleep(0.02)

    def test_usage_node_slot_filters(self):
        self.client.proxy("anthropic", "/v1/messages", {"stream": False})
        self.assertEqual(self.client.usage(TRIAL, slot_id="slot-0")["rows"], 1)
        self.assertEqual(self.client.usage(TRIAL, slot_id="slot-other")["rows"], 0)
        self.assertEqual(self.client.usage(TRIAL, node_id="node-1")["rows"], 1)

    def test_endpoint_ending_v1(self):
        client = model_proxy_client.ProxyClient(self.endpoint + "/v1", self.token)
        self.assertTrue(client.healthz())
        self.assertEqual(client.proxy("anthropic", "/v1/messages",
                                      {"stream": False})["id"], "msg_ok")

    def test_endpoint_exact_binding_rejects_other_paths(self):
        status, _headers, _body = self.service.handle(
            "POST", "/v1/proxy/anthropic/v1/other", self.auth(), self.body())
        self.assertEqual(status, 403)
        self.assertEqual(self.upstream.calls, [])

    def test_openai_chat_json_metered(self):
        self.upstream.behavior["acct-oai"] = {
            "kind": "json", "status": 200,
            "json": {"id": "chatcmpl-1", "usage": {
                "prompt_tokens": 8, "completion_tokens": 4, "total_tokens": 12,
                "prompt_tokens_details": {"cached_tokens": 3}}}}
        result = self.client.proxy("openai_chat", "/v1/chat/completions",
                                   {"stream": False})
        self.assertEqual(result["id"], "chatcmpl-1")
        self.assertEqual(self.client.usage(TRIAL)["totalTokens"], 12)

    def test_openai_responses_sse_metered(self):
        self.upstream.behavior["acct-resp"] = {
            "kind": "sse", "status": 200, "frames": [
                b'event: response.completed\ndata: {"type":"response.completed",'
                b'"response":{"id":"resp_1","usage":{"input_tokens":5,'
                b'"output_tokens":1,"total_tokens":6}}}\n\n']}
        response = self.client.open_stream("openai_responses", "/v1/responses",
                                           {"stream": True})
        try:
            response.read()
        finally:
            response.close()
        self._wait_rows()
        self.assertEqual(self.store.aggregate(trial_id=TRIAL)["totalTokens"], 6)

    def test_openai_chat_sse_metered(self):
        self.upstream.behavior["acct-oai"] = {
            "kind": "sse", "status": 200, "frames": [
                b'data: {"id":"chatcmpl-2","choices":[]}\n\n',
                b'data: {"id":"chatcmpl-2","usage":{"prompt_tokens":3,'
                b'"completion_tokens":4,"total_tokens":7}}\n\n',
                b'data: [DONE]\n\n']}
        response = self.client.open_stream("openai_chat", "/v1/chat/completions",
                                           {"stream": True})
        try:
            response.read()
        finally:
            response.close()
        self._wait_rows()
        self.assertEqual(self.store.aggregate(trial_id=TRIAL)["totalTokens"], 7)

    def test_json_call_metered_and_credential_isolated(self):
        result = self.client.proxy("anthropic", "/v1/messages", {"stream": False})
        self.assertEqual(result["id"], "msg_ok")
        self.assertNotIn("sk-REAL-A", json.dumps(result))
        call = self.upstream.calls[0]
        self.assertEqual(call["headers"].get("x-api-key"), "sk-REAL-A")
        self.assertNotIn(self.token, json.dumps(call["headers"]))
        usage = self.client.usage(TRIAL)
        self.assertEqual(usage["totalTokens"], 17)
        self.assertEqual(usage["rows"], 1)

    def test_worker_token_trial_isolation(self):
        other = self.store.mint_token("trial-other", node_id="node-1", slot_id="slot-0")
        client = model_proxy_client.ProxyClient(self.endpoint, other)
        with self.assertRaises(Refusal):
            client.usage(TRIAL)  # cross-trial read refused

    def test_sse_forward_is_live_and_metered(self):
        paused = threading.Event()
        release = threading.Event()
        self.upstream.behavior["acct-a"] = {
            "kind": "sse", "status": 200,
            "frames": [
                b'event: message_start\ndata: {"type":"message_start","message":'
                b'{"id":"msg_live","model":"claude","usage":{"input_tokens":5}}}\n\n',
                b'event: message_delta\ndata: {"type":"message_delta",'
                b'"usage":{"output_tokens":2}}\n\n',
                b'event: message_stop\ndata: {"type":"message_stop"}\n\n'],
            "pause_at": 0, "paused_event": paused, "frame_release": release}
        response = self.client.open_stream("anthropic", "/v1/messages",
                                           {"stream": True})
        try:
            self.assertTrue(paused.wait(5))
            first = response.readline()
            self.assertIn(b"message_start", first)
            self.assertFalse(release.is_set())  # arrived before upstream finished
            release.set()
            response.read()
        finally:
            response.close()
        deadline = time.time() + 5
        while time.time() < deadline and self.store.aggregate(trial_id=TRIAL)["rows"] == 0:
            time.sleep(0.02)
        self.assertEqual(self.store.aggregate(trial_id=TRIAL)["totalTokens"], 7)

    def test_interrupted_stream_records_partial(self):
        self.upstream.behavior["acct-a"] = {
            "kind": "sse", "status": 200,
            "frames": [
                b'event: message_start\ndata: {"type":"message_start","message":'
                b'{"id":"msg_cut","model":"claude","usage":{"input_tokens":4}}}\n\n',
                b'event: message_delta\ndata: {"type":"message_delta",'
                b'"usage":{"output_tokens":3}}\n\n'],
        }
        status, _headers, body = self.service.handle(
            "POST", "/v1/proxy/anthropic/v1/messages", self.auth(), self.body())
        self.assertEqual(status, 200)
        b"".join(body)  # drain the stream to completion
        usage = self.store.aggregate(trial_id=TRIAL)
        self.assertEqual(usage["totalTokens"], 7)

    def test_failed_call_unknown_not_zero(self):
        self.upstream.behavior["acct-a"] = {"kind": "raw", "status": 500,
                                            "body": b"upstream exploded"}
        status, _headers, _body = self.service.handle(
            "POST", "/v1/proxy/anthropic/v1/messages", self.auth(), self.body())
        self.assertEqual(status, 500)
        usage = self.store.aggregate(trial_id=TRIAL)
        self.assertEqual(usage["totalTokens"], 0)
        self.assertEqual(usage["unknownRows"], 1)

    def test_error_body_redacts_upstream_key(self):
        self.upstream.behavior["acct-a"] = {
            "kind": "raw", "status": 401,
            "body": b"invalid key sk-REAL-A"}
        status, _headers, body = self.service.handle(
            "POST", "/v1/proxy/anthropic/v1/messages", self.auth(), self.body())
        self.assertEqual(status, 401)
        self.assertIn(b"[redacted]", body)
        self.assertNotIn(b"sk-REAL-A", body)

    def test_429_switches_sibling_without_stampede(self):
        self.upstream.behavior["acct-a"] = {"kind": "raw", "status": 429,
                                            "body": b"slow down"}
        self.upstream.behavior["acct-b"] = {"kind": "json", "status": 200,
                                            "json": {"id": "msg_b", "model": "claude",
                                                     "usage": {"input_tokens": 3,
                                                               "output_tokens": 1}}}
        status, _headers, body = self.service.handle(
            "POST", "/v1/proxy/anthropic/v1/messages", self.auth(), self.body())
        self.assertEqual(status, 200)
        self.assertIn(b"msg_b", body)
        self.assertEqual(len([c for c in self.upstream.calls if c["account"] == "acct-a"]), 1)
        # acct-a is cooling now: the next request goes straight to the sibling.
        self.service.handle("POST", "/v1/proxy/anthropic/v1/messages", self.auth(),
                            self.body())
        self.assertEqual(len([c for c in self.upstream.calls if c["account"] == "acct-a"]), 1)

    def test_retry_rechecks_budget_before_sibling(self):
        self.store.ensure_budget(TRIAL, 10)
        received = threading.Event()
        release = threading.Event()
        self.upstream.behavior["acct-a"] = {
            "kind": "raw", "status": 429, "body": b"slow down",
            "received_event": received, "release_event": release}
        self.upstream.behavior["acct-b"] = {"kind": "json", "status": 200,
                                            "json": dict(HEALTHY)}
        result = {}

        def run():
            result["value"] = self.service.handle(
                "POST", "/v1/proxy/anthropic/v1/messages", self.auth(),
                self.body())

        worker = threading.Thread(target=run)
        worker.start()
        self.assertTrue(received.wait(5))
        record = {"usageId": "budget", "provider": "anthropic", "model": "m",
                  "inputTokens": 10, "outputTokens": None, "cacheReadTokens": None,
                  "cacheWriteTokens": None, "totalTokens": 10, "complete": True,
                  "success": True}
        self.store.record_usage(record, trial_id=TRIAL, node_id="node-1",
                                slot_id="slot-0")
        release.set()
        worker.join(10)
        self.assertEqual(result["value"][0], 402)
        self.assertEqual(len([c for c in self.upstream.calls
                              if c["account"] == "acct-b"]), 0)

    def test_budget_exhausted_returns_402_and_forwards_nothing(self):
        self.store.ensure_budget(TRIAL, 10)
        record = {"usageId": "spent", "provider": "anthropic", "model": "m",
                  "inputTokens": 10, "outputTokens": None, "cacheReadTokens": None,
                  "cacheWriteTokens": None, "totalTokens": 10, "complete": True,
                  "success": True}
        self.store.record_usage(record, trial_id=TRIAL, node_id="node-1",
                                slot_id="slot-0")
        status, _headers, body = self.service.handle(
            "POST", "/v1/proxy/anthropic/v1/messages", self.auth(), self.body())
        self.assertEqual(status, 402)
        self.assertIn(b"budget_exhausted", body)
        self.assertEqual(self.upstream.calls, [])

    def test_redirect_not_followed(self):
        other, other_base = _start_upstream()
        self.addCleanup(other.shutdown)
        self.addCleanup(other.server_close)
        self.upstream.behavior["acct-a"] = {
            "kind": "redirect", "status": 302,
            "location": other_base + "/acct-b/v1/messages"}
        status, _headers, _body = self.service.handle(
            "POST", "/v1/proxy/anthropic/v1/messages", self.auth(), self.body())
        self.assertEqual(status, 302)
        self.assertEqual(other.calls, [])

    def test_unknown_provider_egress_denied(self):
        status, _headers, _body = self.service.handle(
            "POST", "/v1/proxy/evil/v1/messages", self.auth(), self.body())
        self.assertEqual(status, 403)
        self.assertEqual(self.upstream.calls, [])

    def test_truncated_nonstream_releases_inflight_and_meters(self):
        self.upstream.behavior["acct-a"] = {"kind": "truncated", "status": 200,
                                            "body": b"partial", "declared": 100}
        status, _headers, _body = self.service.handle(
            "POST", "/v1/proxy/anthropic/v1/messages", self.auth(), self.body())
        self.assertEqual(status, 502)
        self.assertEqual(self.store.aggregate(trial_id=TRIAL)["unknownRows"], 1)
        # The inflight was released on the failure, not left to TTL.
        self.assertIsNotNone(self.store.admit(
            [{"accountId": "acct-a", "tier": 0, "maxConcurrent": 1}],
            tokens=1, now_ms=self.service._now_ms()))

    def test_429_body_usage_is_metered(self):
        service = service_module.ModelProxyService(
            self.store, self.pool, budget=self.guard, max_pool_retries=0)
        self.upstream.behavior["acct-a"] = {
            "kind": "json", "status": 429,
            "json": {"id": "err_1", "usage": {"input_tokens": 6,
                                              "output_tokens": 2}}}
        status, _headers, _body = service.handle(
            "POST", "/v1/proxy/anthropic/v1/messages", self.auth(), self.body())
        self.assertEqual(status, 429)
        self.assertEqual(self.store.aggregate(trial_id=TRIAL)["totalTokens"], 8)

    def test_wire_payloads_pass_center_contract(self):
        self.client.proxy("anthropic", "/v1/messages", {"stream": False})
        for path in ("/v1/usage/" + TRIAL, "/v1/budget/" + TRIAL):
            status, _headers, body = self.service.handle("GET", path, self.auth(), b"")
            self.assertEqual(status, 200)
            document = json.loads(body)
            center_contract.assert_center_contract(document)
        center_contract.assert_center_contract(
            {"ok": False, "error": "budget_exhausted", "details": {}})


class TwoInstanceTest(unittest.TestCase):
    """Two Proxy instances over two independent connections to one store share admission."""

    def _services(self, accounts, db):
        store_a = store_module.open_sqlite(db)
        store_b = store_module.open_sqlite(db)
        self.addCleanup(store_a.close)
        self.addCleanup(store_b.close)
        service_a = service_module.ModelProxyService(
            store_a, pool_module.UpstreamPool(accounts, store_a, cooldown_ms=60_000))
        service_b = service_module.ModelProxyService(
            store_b, pool_module.UpstreamPool(accounts, store_b, cooldown_ms=60_000))
        return store_a, service_a, service_b

    def test_pooled_rpm_no_overshoot_across_instances(self):
        upstream, base = _start_upstream()
        self.addCleanup(upstream.shutdown)
        self.addCleanup(upstream.server_close)
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        store_a, service_a, service_b = self._services(
            _accounts(base, a_limit=3, b_limit=3), Path(temp.name) / "shared.sqlite3")
        token = store_a.mint_token(TRIAL, node_id="node-1", slot_id="slot-0")
        headers = {"Authorization": "Bearer " + token,
                   "Content-Type": "application/json"}
        body = json.dumps({"model": "claude", "stream": False}).encode("utf-8")
        statuses = []
        lock = threading.Lock()
        barrier = threading.Barrier(24)

        def run(service):
            barrier.wait()
            status, _headers, _payload = service.handle(
                "POST", "/v1/proxy/anthropic/v1/messages", headers, body)
            with lock:
                statuses.append(status)

        workers = [threading.Thread(target=run,
                                    args=(service_a if index % 2 == 0 else service_b,))
                   for index in range(24)]
        for worker in workers:
            worker.start()
        for worker in workers:
            worker.join(20)
        self.assertLessEqual(len(upstream.calls), 6)
        self.assertEqual(statuses.count(200), len(upstream.calls))
        for account in ("acct-a", "acct-b"):
            self.assertLessEqual(
                len([c for c in upstream.calls if c["account"] == account]), 3)

    def test_bounded_probes_under_concurrent_429(self):
        upstream, base = _start_upstream()
        self.addCleanup(upstream.shutdown)
        self.addCleanup(upstream.server_close)
        upstream.behavior["acct-a"] = {"kind": "raw", "status": 429, "body": b"slow"}
        upstream.behavior["acct-b"] = {"kind": "json", "status": 200,
                                       "json": dict(HEALTHY)}
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        store_a, service_a, service_b = self._services(
            _accounts(base, max_concurrent=1), Path(temp.name) / "shared.sqlite3")
        token = store_a.mint_token(TRIAL, node_id="node-1", slot_id="slot-0")
        headers = {"Authorization": "Bearer " + token,
                   "Content-Type": "application/json"}
        body = json.dumps({"model": "claude", "stream": False}).encode("utf-8")
        statuses = []
        lock = threading.Lock()
        barrier = threading.Barrier(12)

        def run(service):
            barrier.wait()
            status, _headers, _payload = service.handle(
                "POST", "/v1/proxy/anthropic/v1/messages", headers, body)
            with lock:
                statuses.append(status)

        workers = [threading.Thread(target=run,
                                    args=(service_a if index % 2 == 0 else service_b,))
                   for index in range(12)]
        for worker in workers:
            worker.start()
        for worker in workers:
            worker.join(20)
        # The maxConcurrent=1 cap means at most one probe dials acct-a even though many
        # threads raced for it — the cooldown is never outpaced by a herd.
        self.assertEqual(len([c for c in upstream.calls if c["account"] == "acct-a"]), 1)
        self.assertGreaterEqual(len([c for c in upstream.calls
                                     if c["account"] == "acct-b"]), 1)
        self.assertEqual(statuses.count(200) + statuses.count(429), 12)
        self.assertGreaterEqual(statuses.count(200), 1)
        self.assertGreaterEqual(statuses.count(429), 1)


# --- plan mutex (real loader) -------------------------------------------------------


class PlanMutexTest(unittest.TestCase):
    def test_proxy_requires_local_quota_routing_disabled(self):
        document = v2_document(cluster={
            "enabled": True, "modelProxyUrl": "https://proxy.example.com"})
        with self.assertRaises(Refusal) as caught:
            plan_module.validate(document)
        self.assertEqual(caught.exception.details.get("reason"),
                         "model_proxy_requires_quota_routing_disabled")

    def test_proxy_with_mutex_disabled_validates(self):
        plan = plan_module.validate(v2_document(cluster={
            "enabled": True, "modelProxyUrl": "https://proxy.example.com",
            "disableLocalQuotaRouting": True}))
        self.assertEqual(model_proxy_client.proxy_url(plan),
                         "https://proxy.example.com")
        self.assertTrue(model_proxy_client.proxy_configured(plan))

    def test_single_machine_plan_is_not_proxied(self):
        plan = plan_module.validate(v2_document())
        self.assertIsNone(model_proxy_client.proxy_url(plan))
        self.assertFalse(model_proxy_client.proxy_configured(plan))
        self.assertEqual(model_proxy_client.proxy_env(plan, "/tmp/token"), {})


class ServerEntryTest(unittest.TestCase):
    def test_mint_token_writes_0600_and_resolves(self):
        with tempfile.TemporaryDirectory() as temp:
            db = Path(temp) / "entry.sqlite3"
            out = Path(temp) / "proxy.token"
            code = server_entry.main([
                "mint-token", "--db", str(db), "--trial", TRIAL, "--node", "n1",
                "--slot", "s1", "--out", str(out)])
            self.assertEqual(code, 0)
            self.assertEqual(stat.S_IMODE(out.stat().st_mode) & 0o077, 0)
            raw = model_proxy_client.read_proxy_token(out)
            store = store_module.open_sqlite(db)
            try:
                self.assertEqual(store.resolve_token(raw)["trialId"], TRIAL)
            finally:
                store.close()

    def test_unreadable_config_refused(self):
        with tempfile.TemporaryDirectory() as temp:
            code = server_entry.main([
                "serve", "--config", str(Path(temp) / "missing.json"),
                "--db", str(Path(temp) / "x.sqlite3")])
            self.assertEqual(code, 1)


if __name__ == "__main__":
    unittest.main()
