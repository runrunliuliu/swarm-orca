"""Node agent + Global Control Plane tests (issue #666 / C3).

D-level offline coverage for the frozen acceptance surface:

* node config -> CP register -> local-only `node-plan.v2.json` materialization,
  with `limits.trialDeadlineAt` never rewritten;
* CP `stop`/budget-callback -> local `stop.v1.json` for cutoff/drain/archive;
* bounded exponential-backoff reconnect that touches neither the plan nor the
  deadline;
* a two-node stub where one node is hard-killed (lease -> `lost`, booked slots
  released as gaps, no global abort) and a 100% budget callback broadcasts stop,
  drains, archives with SHA256 read-back and yields a §4.2-clean cluster summary.
"""

import contextlib
import hashlib
import io
import json
import os
import stat
import sys
import tempfile
import threading
import time
import unittest
from datetime import datetime, timezone
from pathlib import Path

from coordinator_io import canonical
import control_plane_server
from peer_swarm import board_client, control_plane, node_agent, plan as plan_module
from peer_swarm.center_contract import assert_center_contract
from peer_swarm.errors import Refusal
from remote_board import store as remote_board_store
from remote_board.service import BoardService, make_server as make_board_server

TRIAL = "trial-c3"
DEADLINE = "2999-01-01T00:00:00+00:00"


def _member(member_id, group, order=0):
    return {"memberId": member_id, "group": group, "order": order,
            "grantRef": {"path": "/srv/grants/%s.json" % member_id,
                         "sha256": hashlib.sha256(member_id.encode()).hexdigest()}}


def _plan_document(members):
    return {
        "schemaVersion": 2,
        "trialId": TRIAL,
        "task": {"prompt": "Summarise the repository.",
                 "promptSha256": plan_module.prompt_hash("Summarise the repository.")},
        "runtime": {"cli": "orca", "agent": "trae", "model": "gpt-5.6-sol"},
        "baseline": {"repo": "/srv/scaffold", "baseSha": "a" * 40,
                     "scaffoldSha": "b" * 40},
        "members": members,
        "limits": {"maxWorkers": 4, "controllerLimit": 2, "launchSkewMs": 30_000,
                   "startupTimeoutMs": 120_000, "perWorkerDurationMs": 900_000,
                   "trialDeadlineAt": DEADLINE, "stopGraceMs": 30_000,
                   "evaluatorDrainMs": 60_000},
        "budget": {"maxSubmissions": 12, "maxTokens": 1_000},
        "board": {"enabled": True},
        "lifecycle": {"mode": "rolling_generation", "perGenerationDurationMs": 600_000,
                      "maxGenerationsPerSlot": 8, "retireGraceMs": 30_000,
                      "respawnCooldownMs": 5_000, "silenceTimeoutMs": 120_000,
                      "coldStartContextMaxBytes": 16_384},
        "evaluator": None,
        "selection": {"direction": "maximize",
                      "tieBreak": ["earliestAccepted", "candidateSha256"]},
    }


TWO_MEMBERS = [_member("m-1", "g-1"), _member("m-2", "g-2")]
MANIFEST = {"slots": [{"slotId": "slot-a", "memberIndexes": [0]},
                      {"slotId": "slot-b", "memberIndexes": [1]}],
            "leaseTimeoutMs": 1_000, "heartbeatIntervalMs": 15_000}


class DirectTransport:
    """In-process stand-in for `NodeAgentTransport` over `ControlPlaneService.handle`."""

    def __init__(self, service, token, trial=TRIAL):
        self.service = service
        self.token = token
        self.trial = trial
        self.heartbeats = 0
        self.uploads = []

    def _call(self, method, path, *, body=None, raw=None, query=None):
        headers = {"Authorization": "Bearer " + self.token}
        payload = raw if raw is not None else (
            canonical(body) + b"\n" if body is not None else b"")
        status, document = self.service.handle(method, path, query or "",
                                               headers, payload)
        if status >= 400 or document.get("ok") is False:
            details = document.get("details") or {}
            raise Refusal(document.get("error") or "peer_cp_error", **details)
        return document

    def register(self, node_id, capacity_slots, plan_sha256=None):
        body = {"capacitySlots": int(capacity_slots)}
        if plan_sha256:
            body["planSha256"] = plan_sha256
        return self._call("POST", "/v1/trials/%s/nodes/%s/register" % (
            self.trial, node_id), body=body)

    def plan(self, node_id):
        return self._call("GET", "/v1/trials/%s/nodes/%s/plan" % (
            self.trial, node_id))

    def heartbeat(self, node_id, overview):
        self.heartbeats += 1
        return self._call("POST", "/v1/trials/%s/nodes/%s/heartbeat" % (
            self.trial, node_id), body=overview)

    def upload_file(self, node_id, name, sha256, data):
        self.uploads.append(name)
        return self._call("PUT", "/v1/trials/%s/nodes/%s/archive" % (
            self.trial, node_id), raw=bytes(data),
            query={"path": name, "sha256": sha256})


class MockModelProxy:
    """The C3a boundary: a Mock Model Proxy reporting trial usage to the CP."""

    def __init__(self, service, token):
        self.service = service
        self.token = token

    def report_usage(self, trial_id, used_tokens, max_tokens,
                     coverage="complete"):
        body = {"usedTokens": used_tokens, "maxTokens": max_tokens,
                "coverage": coverage}
        status, document = self.service.handle(
            "POST", "/v1/trials/%s/budget" % trial_id, "",
            {"Authorization": "Bearer " + self.token},
            canonical(body) + b"\n")
        if status >= 400 or document.get("ok") is False:
            details = document.get("details") or {}
            raise Refusal(document.get("error") or "peer_cp_error", **details)
        return document


class FakeRunner:
    """A runner that stays up until the local stop marker exists, then archives."""

    def __init__(self, agent):
        self.agent = agent
        self.polls = 0
        self.archived = False

    def _archive_once(self):
        if self.archived:
            return
        self.archived = True
        archive = self.agent.archive_dir / ("trial-%s-node" % TRIAL)
        (archive / "capture").mkdir(mode=0o700, parents=True, exist_ok=True)
        (archive / "capture" / "trial-summary.json").write_text(json.dumps({
            "schemaVersion": 1, "kind": "peer_trial_summary", "trialId": TRIAL,
            "members": [], "gaps": []}) + "\n", encoding="utf-8")
        generations = {"schemaVersion": 1, "kind": "peer_trial_generations",
                       "trialId": TRIAL,
                       "generations": [{"slotId": "slot-a", "generation": 1,
                                        "usage": {"tokens": 5}}],
                       "gaps": []}
        (self.agent.state_dir / "generations.v1.json").write_text(
            json.dumps(generations) + "\n", encoding="utf-8")

    def poll(self):
        self.polls += 1
        if self.agent.stop_path.exists():
            self._archive_once()
            return 0
        return None

    def terminate(self):
        pass

    def wait(self, timeout=None):
        return 0


class NodeAgentCase(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.now = [time.time()]
        self.store = control_plane.ControlPlaneStore.open_memory()
        self.addCleanup(self.store.close)
        self.cp_archive = self.root / "cp-archive"
        self.cp_archive.mkdir()
        self.service = control_plane.ControlPlaneService(
            self.store, archive_dir=self.cp_archive, clock=lambda: self.now[0],
            default_lease_timeout_ms=1_000,
            default_heartbeat_interval_ms=15_000)
        self.plan_path = self.root / "plan-template.json"
        document = _plan_document(TWO_MEMBERS)
        self.plan_path.write_text(json.dumps(document) + "\n", encoding="utf-8")
        self.template = plan_module.validate(document,
                                             require_future_deadline=False)
        self._tokens = {}
        self.store.register_trial(TRIAL, self._manifest(), now=self.now[0])

    def _manifest(self):
        return {"schemaVersion": 1, "trialId": TRIAL, "slots": MANIFEST["slots"],
                "leaseTimeoutMs": MANIFEST["leaseTimeoutMs"],
                "heartbeatIntervalMs": MANIFEST["heartbeatIntervalMs"]}

    def token(self, node_id, scopes=("node",)):
        key = (node_id, tuple(scopes))
        if key not in self._tokens:
            self._tokens[key] = self.store.mint_token(
                trial_id=TRIAL, node_id=node_id, scopes=list(scopes),
                ttl_seconds=3600, now=self.now[0])
        return self._tokens[key]

    def operator_token(self):
        key = ("*", ("operator", "service"))
        if key not in self._tokens:
            self._tokens[key] = self.store.mint_token(
                trial_id="*", node_id="*", scopes=["operator", "service"],
                ttl_seconds=3600, now=self.now[0])
        return self._tokens[key]

    def service_token(self):
        key = ("*", ("service",))
        if key not in self._tokens:
            self._tokens[key] = self.store.mint_token(
                trial_id="*", node_id="*", scopes=["service"],
                ttl_seconds=3600, now=self.now[0])
        return self._tokens[key]

    def service_call(self, method, path, body=None, token=None):
        raw = canonical(body) + b"\n" if body is not None else b""
        headers = {"Authorization": "Bearer " + (token or self.operator_token())}
        status, document = self.service.handle(method, path, "", headers, raw)
        self.assertLess(status, 400, document)
        self.assertTrue(document.get("ok"), document)
        return document

    def agent(self, node_id, *, capacity=1, transport=None, runner=None,
              sleeps=None):
        node_dir = self.root / node_id
        token_file = node_dir / "node-token"
        token_file.parent.mkdir(parents=True, exist_ok=True)
        token_file.write_text(self.token(node_id) + "\n", encoding="utf-8")
        os.chmod(token_file, 0o600)
        state = node_dir / "work" / "state"
        archive = node_dir / "archive"
        config = {
            "schemaVersion": 1, "kind": "peer_node_agent_config",
            "trialId": TRIAL, "controlPlaneUrl": "http://control-plane.test",
            "nodeId": node_id, "capacitySlots": capacity,
            "nodeTokenFile": str(token_file), "planFile": str(self.plan_path),
            "stateDir": str(state), "archiveDir": str(archive),
            "heartbeatIntervalMs": 1_000, "retryBackoffMs": 100,
            "retryBackoffMaxMs": 1_000, "readinessTimeoutMs": 5_000,
            "runnerPollSeconds": 0.05,
            "readinessArgv": [sys.executable, "-c", "print('ready')"],
            "runnerArgv": ["/bin/true"],
        }
        config_path = node_dir / "node-config.json"
        config_path.write_text(json.dumps(config) + "\n", encoding="utf-8")
        parsed = node_agent.read_config(config_path)
        agent = node_agent.NodeAgent(
            parsed,
            transport=transport or DirectTransport(self.service,
                                                   self.token(node_id)),
            runner_factory=(lambda argv: runner(agent)) if runner else None,
            sleep=(sleeps.append if sleeps is not None else None))
        agent._ensure_dirs()
        return agent

    def test_register_materialize_and_heartbeat_keep_deadline(self):
        agent = self.agent("node-1")
        registration = agent.register_with_backoff()
        self.assertEqual(registration["assignment"]["slots"],
                         [{"slotId": "slot-a", "memberIndexes": [0],
                           "state": "assigned"}])
        before = self.plan_path.read_bytes()
        plan = agent.materialize_plan(registration)
        self.assertEqual(plan["limits"]["trialDeadlineAt"], DEADLINE)
        self.assertEqual([member["memberId"] for member in plan["members"]],
                         ["m-1"])
        self.assertEqual(plan["cluster"]["nodeId"], "node-1")
        self.assertTrue(plan["cluster"]["enabled"])
        agent.check_readiness()
        response = agent.heartbeat_once()
        self.assertIsNone(response.get("stop"))
        self.assertEqual(self.plan_path.read_bytes(), before)
        stored = self.store.node_slots(TRIAL, "node-1")
        self.assertEqual([row["slotId"] for row in stored], ["slot-a"])

    def test_budget_callback_writes_local_stop_marker(self):
        agent = self.agent("node-1")
        registration = agent.register_with_backoff()
        agent.materialize_plan(registration)
        result = self.service_call("POST", "/v1/trials/%s/budget" % TRIAL,
                                   {"usedTokens": 1_000, "maxTokens": 1_000,
                                    "coverage": "complete"})
        self.assertEqual(result["stop"]["reason"], "budget_exhausted")
        response = agent.heartbeat_once()
        self.assertEqual(response["stop"]["reason"], "budget_exhausted")
        marker = json.loads(agent.stop_path.read_text(encoding="utf-8"))
        self.assertEqual(marker["schemaVersion"], 1)
        self.assertEqual(marker["reason"], "budget_exhausted")
        self.assertEqual(marker["source"], "model_proxy")
        node_plan = plan_module.validate(
            json.loads(agent.plan_path.read_text(encoding="utf-8")),
            require_future_deadline=False)
        self.assertEqual(node_plan["limits"]["trialDeadlineAt"], DEADLINE)

    def test_heartbeat_rejects_executor_private_overview_fields(self):
        agent = self.agent("node-1")
        agent.register_with_backoff()
        base = {"nodeId": "node-1", "state": "running", "activeSlots": 1,
                "totalGenerations": 0, "frozenSlots": 0, "slotIds": ["slot-a"],
                "memBytes": 1, "diskFreeBytes": 1, "gaps": []}
        for extra in ({"terminalHandle": "term_private"},
                      {"worktreeId": "wt_private"},
                      {"stateDir": "/private/host/path"}):
            body = dict(base)
            body.update(extra)
            status, document = self.service.handle(
                "POST", "/v1/trials/%s/nodes/node-1/heartbeat" % TRIAL, "",
                {"Authorization": "Bearer " + self.token("node-1")},
                canonical(body) + b"\n")
            self.assertEqual(status, 400, document)
            self.assertEqual(document.get("error"),
                             "peer_center_contract_violation")

    def test_readiness_refuses_nonzero_orcad_probe(self):
        agent = self.agent("node-1")
        registration = agent.register_with_backoff()
        agent.materialize_plan(registration)
        agent.config["readinessArgv"] = [
            sys.executable, "-c", "raise SystemExit(3)"]
        with self.assertRaises(Refusal) as raised:
            agent.check_readiness()
        self.assertEqual(raised.exception.code, "peer_node_orca_not_ready")
        self.assertEqual(raised.exception.details.get("reason"),
                         "readiness_exit")

    def test_reconnect_backoff_never_rewrites_plan(self):
        sleeps = []
        calls = {"heartbeat": 0}

        class Flaky:
            def heartbeat(self, node_id, overview):
                calls["heartbeat"] += 1
                if calls["heartbeat"] < 3:
                    raise node_agent.TransportUnavailable("connection_reset")
                return {"ok": True, "stop": None}

            def register(self, *args, **kwargs):  # pragma: no cover - unused
                raise AssertionError("register must not be retried here")

            def upload_file(self, *args, **kwargs):  # pragma: no cover
                raise AssertionError("upload must not run here")

        agent = self.agent("node-1", transport=Flaky(), sleeps=sleeps)
        agent.register_with_backoff = lambda: {"assignment": {"slots": [
            {"slotId": "slot-a", "memberIndexes": [0], "state": "assigned"}]}}
        agent.materialize_plan(agent.register_with_backoff())
        before = agent.plan_path.read_bytes()
        response = agent.heartbeat_with_backoff()
        self.assertTrue(response["ok"])
        self.assertEqual(calls["heartbeat"], 3)
        self.assertEqual(sleeps, [0.1, 0.2])
        self.assertEqual(agent.plan_path.read_bytes(), before)
        self.assertEqual(agent._plan["limits"]["trialDeadlineAt"], DEADLINE)

    def test_control_plane_server_mint_token_cli(self):
        db = self.root / "control-plane.sqlite3"
        out = self.root / "service-token"
        argv = ["mint-token", "--db", str(db), "--trial", "*", "--node", "*",
                "--scopes", "service", "--out", str(out)]
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(control_plane_server.main(argv), 0)
        self.assertEqual(stat.S_IMODE(out.stat().st_mode), 0o600)
        self.assertTrue(out.read_text(encoding="utf-8").strip())
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(control_plane_server.main(argv), 1)

    def test_node_agent_transport_http_round_trip(self):
        server = control_plane.make_server(self.service, "127.0.0.1", 0)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.shutdown)
        self.addCleanup(server.server_close)
        endpoint = "http://127.0.0.1:%d" % server.server_address[1]
        transport = node_agent.NodeAgentTransport(
            endpoint, self.token("node-http"), TRIAL, timeout=5.0)
        agent = self.agent("node-http", transport=transport)
        registration = agent.register_with_backoff()
        self.assertEqual(registration["assignment"]["slots"][0]["slotId"],
                         "slot-a")
        agent.materialize_plan(registration)
        response = agent.heartbeat_once()
        self.assertTrue(response["ok"])
        payload = b"{\"ok\":true}\n"
        sha = hashlib.sha256(payload).hexdigest()
        uploaded = transport.upload_file("node-http", "probe.json", sha, payload)
        self.assertTrue(uploaded["ok"])
        stored = self.cp_archive / TRIAL / "node-http" / "probe.json"
        self.assertEqual(hashlib.sha256(stored.read_bytes()).hexdigest(), sha)

    def test_two_node_stub_kill_isolation_budget_stop_and_cluster_summary(self):
        # Wire the frozen C1/C2/C3a boundaries into the same stub: the node plan
        # selects the Remote Board backend and pins the Merge Train section, and
        # the budget circuit-breaker arrives through the Mock Model Proxy callback.
        board_store = remote_board_store.open_sqlite(":memory:")
        self.addCleanup(board_store.close)
        board_now = datetime(2026, 12, 29, 12, 0, 0, tzinfo=timezone.utc)
        board_service = BoardService(board_store, clock=lambda: board_now)
        board_server = make_board_server(board_service, "127.0.0.1", 0)
        board_thread = threading.Thread(target=board_server.serve_forever,
                                        daemon=True)
        board_thread.start()
        self.addCleanup(board_server.shutdown)
        self.addCleanup(board_server.server_close)
        board_endpoint = "http://127.0.0.1:%d/v1" % board_server.server_address[1]
        board_token = board_store.mint_token(
            TRIAL, node_id="node-1", slot_id="slot-a", generation=1,
            scopes=["worker", "observer", "service"], ttl_seconds=900,
            now=board_now)
        board_token_file = self.root / "board-token"
        board_token_file.write_text(board_token + "\n", encoding="utf-8")
        os.chmod(board_token_file, 0o600)
        document = _plan_document(TWO_MEMBERS)
        document["board"] = {
            "enabled": True, "backend": "remote_http",
            "remote": {"endpoint": board_endpoint,
                       "tokenFile": str(board_token_file),
                       "snapshotMaxBytes": 4096}}
        document["integration"] = {
            "enabled": True,
            "remoteUrl": "https://git.example.com/org/repo.git",
            "mainBranch": "main", "branchPrefix": "peer/",
            "verifyCommand": ["./verify.sh"], "verifyTimeoutMs": 60_000,
            "verifyLimits": {"cpuSeconds": 60, "memoryBytes": 268_435_456},
            "mergeStrategy": "rebase_ff_only", "maxQueueDepth": 4,
            "mode": "external",
            "mergeTrain": {"batchSize": 2, "maxSpeculativeBatches": 1,
                           "verifierConcurrency": 1}}
        self.plan_path.write_text(json.dumps(document) + "\n",
                                  encoding="utf-8")
        self.template = plan_module.validate(document,
                                             require_future_deadline=False)

        node1 = self.agent("node-1")
        node1.runner = None
        runners = {}
        node1._runner_factory = lambda argv: runners.setdefault(
            "node-1", FakeRunner(node1))
        node1.register_with_backoff()  # claims slot-a before node-2 registers
        node2 = self.agent("node-2")
        registration2 = node2.register_with_backoff()
        self.assertEqual(registration2["assignment"]["slots"][0]["slotId"],
                         "slot-b")
        node2.heartbeat_once()  # online, then the process is "hard-killed"

        result_box = {}

        def run_node1():
            result_box["result"] = node1.run()

        thread = threading.Thread(target=run_node1, daemon=True)
        thread.start()
        deadline = time.time() + 10
        transport1 = node1.transport
        while getattr(transport1, "heartbeats", 0) < 1 and time.time() < deadline:
            time.sleep(0.01)
        self.assertGreaterEqual(transport1.heartbeats, 1)

        # node-2 goes silent past the 1s lease; node-1's next heartbeat sweeps it.
        self.now[0] += 2.0
        time.sleep(0.05)
        proxy = MockModelProxy(self.service, self.service_token())
        budget_result = proxy.report_usage(TRIAL, 1_000, 1_000, "complete")
        self.assertEqual(budget_result["stop"]["reason"], "budget_exhausted")
        thread.join(timeout=10)
        self.assertFalse(thread.is_alive())
        result = result_box["result"]
        self.assertEqual(result["state"], "exited")
        self.assertEqual(result["exitCode"], 0)

        nodes = {row["nodeId"]: row for row in self.store.list_nodes(TRIAL)}
        self.assertEqual(nodes["node-1"]["state"], "online")
        self.assertEqual(nodes["node-2"]["state"], "lost")
        assignments = {row["slotId"]: row for row in
                       self.store.list_assignments(TRIAL)}
        self.assertEqual(assignments["slot-a"]["state"], "assigned")
        self.assertEqual(assignments["slot-a"]["nodeId"], "node-1")
        self.assertEqual(assignments["slot-b"]["state"], "lost")
        codes = [event["code"] for event in self.store.events(TRIAL)]
        self.assertIn("node_lost", codes)
        self.assertIn("node_marked_lost", codes)
        self.assertIn("stop_requested", codes)

        marker = json.loads(node1.stop_path.read_text(encoding="utf-8"))
        self.assertEqual(marker["reason"], "budget_exhausted")

        # Archive read-back: CP stored bytes whose sha256 matches the manifest rows.
        artifacts = self.store.list_artifacts(TRIAL)
        self.assertEqual({row["path"] for row in artifacts},
                         {"trial-summary.json", "generations.v1.json",
                          "node-archive.v1.json"})
        for row in artifacts:
            stored = self.cp_archive / TRIAL / row["nodeId"] / row["path"]
            self.assertTrue(stored.is_file())
            self.assertEqual(hashlib.sha256(stored.read_bytes()).hexdigest(),
                             row["sha256"])
        manifest = json.loads(
            (self.cp_archive / TRIAL / "node-1" / "node-archive.v1.json")
            .read_text(encoding="utf-8"))
        self.assertEqual(manifest["kind"], "peer_node_archive_manifest")
        self.assertEqual(manifest["nodeId"], "node-1")
        self.assertTrue(all(not item["path"].startswith("/")
                            for item in manifest["files"]))

        # The materialized node plan kept the C1 remote Board pin and the C2
        # Merge Train section; the remote client probes /healthz fail-closed.
        node_plan = plan_module.validate(
            json.loads(node1.plan_path.read_text(encoding="utf-8")),
            require_future_deadline=False)
        self.assertEqual(node_plan["board"]["backend"], "remote_http")
        self.assertEqual(node_plan["board"]["remote"]["endpoint"],
                         board_endpoint)
        self.assertEqual(node_plan["integration"]["mergeTrain"]["batchSize"], 2)
        remote_board = board_client.board_client_for(node_plan, None)
        self.assertEqual(remote_board.trial_id, TRIAL)
        self.assertIn("posts", remote_board.list("node-run"))

        summary = self.service_call("GET", "/v1/trials/%s/summary" % TRIAL
                                    )["summary"]
        assert_center_contract(summary, field="clusterSummary")
        self.assertEqual(summary["kind"], "peer_cluster_trial_summary")
        self.assertEqual(summary["state"], "stopped")
        self.assertEqual(summary["stop"]["reason"], "budget_exhausted")
        self.assertEqual(summary["budget"]["coverage"], "complete")
        by_node = {row["nodeId"]: row for row in summary["nodes"]}
        self.assertEqual(by_node["node-1"]["state"], "online")
        self.assertEqual(by_node["node-2"]["state"], "lost")
        slot_rows = {row["slotId"]: row for row in summary["slots"]}
        self.assertEqual(slot_rows["slot-a"]["state"], "assigned")
        self.assertEqual(slot_rows["slot-b"]["state"], "lost")
        self.assertTrue(all(not item["path"].startswith("/")
                            for item in summary["archive"]))


if __name__ == "__main__":
    unittest.main()
