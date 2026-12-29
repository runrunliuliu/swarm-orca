"""Multi-host C0 contract (#662): plan v2 extensions, the BoardClient seam, §4.2 gate.

Three frozen surfaces are pinned here:

* Plan v2 `board.backend`/`board.remote`, `integration.mode`/`mergeTrain`, `cluster` —
  every field optional, every cross-field rule fail-closed, and a pre-C0 plan
  validating byte-identically (no new field may become required).
* `board_client.py` — `LocalOrcaBoardClient` is behavior-identical to calling
  `native.board_inspect` directly, and `board_client_for` selects the backend
  fail-closed: `remote_http` (C1, #665) builds and probes a `RemoteHttpBoardClient`
  or refuses — it never silently reads the local SQLite Board under a remote plan.
* `center_contract.py` — the §4.2 executor-agnostic vocabulary: six logical ids,
  no executor-private fields, no host-absolute paths.
"""

import json
import tempfile
import threading
import types
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest import mock

from peer_swarm import board_client as board_client_module
from peer_swarm import center_contract, plan as plan_module
from peer_swarm import scheduler as scheduler_module
from peer_swarm.board_client import (LocalOrcaBoardClient, as_board_client,
                                     board_client_for)
from peer_swarm.errors import Refusal
from peer_swarm.integrator import Integrator

from core.test_peer_integrator import FakeBoard


def member(member_id="peer-1", group="g0", order=0):
    return {"memberId": member_id, "group": group, "order": order,
            "grantRef": {"path": "/srv/grant.json", "sha256": "c" * 64}}


LIFECYCLE = {"mode": "rolling_generation", "perGenerationDurationMs": 600_000,
             "maxGenerationsPerSlot": 8, "retireGraceMs": 30_000,
             "respawnCooldownMs": 5_000, "silenceTimeoutMs": 120_000,
             "coldStartContextMaxBytes": 16_384}

INTEGRATION = {"enabled": True, "remoteUrl": "https://git.example.com/org/repo.git",
               "mainBranch": "main", "branchPrefix": "peer/",
               "verifyCommand": ["./verify.sh"], "verifyTimeoutMs": 120_000,
               "verifyLimits": {"cpuSeconds": 60, "memoryBytes": 1_073_741_824},
               "mergeStrategy": "rebase_ff_only", "maxQueueDepth": 16}

BOARD_REMOTE = {"endpoint": "https://board.example.com", "tokenFile": "/srv/board-token"}


def v2_document(**overrides):
    document = {
        "schemaVersion": 2,
        "trialId": "trial-multi",
        "task": {"prompt": "Summarise the repository.",
                 "promptSha256": plan_module.prompt_hash("Summarise the repository.")},
        "runtime": {"cli": "orca", "agent": "trae", "model": "gpt-5.6-sol"},
        "baseline": {"repo": "/srv/scaffold", "baseSha": "a" * 40,
                     "scaffoldSha": "b" * 40},
        "members": [member()],
        "limits": {"maxWorkers": 2, "controllerLimit": 1, "launchSkewMs": 30_000,
                   "startupTimeoutMs": 120_000, "perWorkerDurationMs": 900_000,
                   "trialDeadlineAt": "2999-01-01T00:00:00+00:00",
                   "stopGraceMs": 30_000, "evaluatorDrainMs": 60_000},
        "budget": {"maxSubmissions": 12},
        "board": {"enabled": True},
        "lifecycle": dict(LIFECYCLE),
        "evaluator": None,
        "selection": {"direction": "maximize",
                      "tieBreak": ["earliestAccepted", "candidateSha256"]},
    }
    document.update(overrides)
    return document


def refusal_reason(document):
    try:
        plan_module.validate(document)
    except Refusal as error:
        return error
    raise AssertionError("expected a Refusal, plan validated")


class PlanV2MultiHostTest(unittest.TestCase):
    """Every new field optional; every cross-field rule fail-closed."""

    def test_minimal_v2_plan_still_validates(self):
        plan = plan_module.validate(v2_document())
        self.assertEqual(plan["board"], {"enabled": True})

    def test_full_multi_host_plan_validates(self):
        plan = plan_module.validate(v2_document(
            board={"enabled": True, "backend": "remote_http", "remote": BOARD_REMOTE},
            integration={**INTEGRATION, "mode": "external",
                         "mergeTrain": {"batchSize": 4, "maxSpeculativeBatches": 2,
                                        "verifierConcurrency": 4}},
            cluster={"enabled": True, "controlPlaneUrl": "https://control.example.com",
                     "nodeId": "node-1", "nodeTokenFile": "/srv/node-token",
                     "modelProxyUrl": "https://proxy.example.com",
                     "disableLocalQuotaRouting": True}))
        self.assertEqual(plan["integration"]["mode"], "external")
        self.assertEqual(plan["cluster"]["nodeId"], "node-1")

    def test_external_mode_accepts_ssh_remote(self):
        plan = plan_module.validate(v2_document(
            integration={**INTEGRATION, "mode": "external",
                         "remoteUrl": "ssh://git@git.example.com/org/repo.git"}))
        self.assertEqual(plan["integration"]["remoteUrl"],
                         "ssh://git@git.example.com/org/repo.git")

    def test_local_or_default_mode_keeps_path_remote(self):
        # `mode` absent means local: a filesystem remoteUrl stays legal, exactly as before.
        plan = plan_module.validate(v2_document(
            integration={**INTEGRATION, "remoteUrl": "/srv/repo.git"}))
        self.assertEqual(plan["integration"]["remoteUrl"], "/srv/repo.git")

    def test_board_remote_under_local_backend_refused(self):
        for board in ({"enabled": True, "remote": BOARD_REMOTE},
                      {"enabled": True, "backend": "local_orca", "remote": BOARD_REMOTE},
                      # `null` is a declared block, not an absent one: the TS `.optional()`
                      # refuses it, so Python refuses by presence too.
                      {"enabled": True, "remote": None},
                      {"enabled": True, "backend": "local_orca", "remote": None}):
            with self.subTest(board=board):
                error = refusal_reason(v2_document(board=board))
                self.assertEqual(error.details.get("reason"),
                                 "board_remote_requires_remote_backend")

    def test_remote_http_null_remote_refused(self):
        error = refusal_reason(v2_document(
            board={"enabled": True, "backend": "remote_http", "remote": None}))
        self.assertEqual(error.details.get("reason"), "object_required")

    def test_remote_http_requires_the_remote_block(self):
        error = refusal_reason(v2_document(
            board={"enabled": True, "backend": "remote_http"}))
        self.assertEqual(error.details.get("reason"), "missing_field")
        error = refusal_reason(v2_document(
            board={"enabled": True, "backend": "remote_http",
                   "remote": {"endpoint": "https://board.example.com"}}))
        self.assertEqual(error.details.get("reason"), "missing_field")

    def test_remote_endpoint_must_be_an_http_url_with_host(self):
        for endpoint in ("not-a-url", "ftp://board.example.com",
                         "https:///board", "https://", "https://has space.example.com",
                         # `.hostname` parses these fine; `.port`/`new URL` is what refuses.
                         "https://host:bad/repo", "https://host:99999/repo"):
            with self.subTest(endpoint=endpoint):
                error = refusal_reason(v2_document(
                    board={"enabled": True, "backend": "remote_http",
                           "remote": {**BOARD_REMOTE, "endpoint": endpoint}}))
                self.assertEqual(error.details.get("reason"),
                                 "url_with_host_required")

    def test_unknown_board_backend_refused(self):
        error = refusal_reason(v2_document(
            board={"enabled": True, "backend": "carrier_pigeon"}))
        self.assertEqual(error.details.get("reason"), "board_backend_unsupported")

    def test_external_mode_requires_a_git_remote_url(self):
        for remote in ("/srv/repo.git", "repo.git", "https:///repo.git"):
            with self.subTest(remote=remote):
                error = refusal_reason(v2_document(
                    integration={**INTEGRATION, "mode": "external",
                                 "remoteUrl": remote}))
                self.assertEqual(error.details.get("reason"),
                                 "url_with_host_required")

    def test_unknown_integration_mode_refused(self):
        error = refusal_reason(v2_document(
            integration={**INTEGRATION, "mode": "hybrid"}))
        self.assertEqual(error.details.get("reason"), "integration_mode_unsupported")

    def test_merge_train_shape_is_fully_pinned(self):
        for merge_train in ({"batchSize": 4},
                            {"batchSize": 4, "maxSpeculativeBatches": 2,
                             "verifierConcurrency": 4, "extra": 1},
                            {"batchSize": 0, "maxSpeculativeBatches": 2,
                             "verifierConcurrency": 4}):
            with self.subTest(merge_train=merge_train):
                refusal_reason(v2_document(
                    integration={**INTEGRATION, "mergeTrain": merge_train}))

    def test_cluster_proxy_requires_quota_routing_disabled(self):
        error = refusal_reason(v2_document(
            cluster={"enabled": True,
                     "modelProxyUrl": "https://proxy.example.com"}))
        self.assertEqual(error.details.get("reason"),
                         "model_proxy_requires_quota_routing_disabled")
        # `enabled: false` is a declaration, not routing: the rule does not fire.
        plan_module.validate(v2_document(
            cluster={"enabled": False,
                     "modelProxyUrl": "https://proxy.example.com"}))

    def test_cluster_fields_are_validated_when_present(self):
        for cluster in ({"enabled": True, "controlPlaneUrl": "not-a-url"},
                        {"enabled": True, "nodeTokenFile": "relative/token"},
                        {"enabled": True, "unexpected": 1}):
            with self.subTest(cluster=cluster):
                refusal_reason(v2_document(cluster=cluster))

    def test_v1_plan_rejects_the_new_sections(self):
        # The v1 board object stays `{enabled}`-only and `cluster` is not a v1 field:
        # a pre-C0 reader must refuse the document rather than silently drop it.
        document = {
            "schemaVersion": 1,
            "trialId": "trial-v1", 
            "task": {"prompt": "Summarise the repository.",
                     "promptSha256": plan_module.prompt_hash("Summarise the repository.")},
            "runtime": {"cli": "orca", "agent": "trae", "model": "gpt-5.6-sol"},
            "baseline": {"repo": "/srv/scaffold", "baseSha": "a" * 40,
                         "scaffoldSha": "b" * 40},
            "members": [member()],
            "limits": {"maxWorkers": 2, "controllerLimit": 1, "launchSkewMs": 30_000,
                       "startupTimeoutMs": 120_000, "perWorkerDurationMs": 900_000,
                       "trialDeadlineAt": "2999-01-01T00:00:00+00:00",
                       "stopGraceMs": 30_000, "evaluatorDrainMs": 60_000},
            "budget": {"maxSubmissions": 12},
            "board": {"enabled": False, "backend": "remote_http"},
            "evaluator": None,
            "selection": {"direction": "maximize",
                          "tieBreak": ["earliestAccepted", "candidateSha256"]},
        }
        error = refusal_reason(document)
        self.assertEqual(error.details.get("reason"), "unknown_field")
        document["board"] = {"enabled": False}
        document["cluster"] = {"enabled": True}
        error = refusal_reason(document)
        self.assertEqual(error.details.get("reason"), "unknown_field")


class BoardClientSeamTest(unittest.TestCase):
    """`LocalOrcaBoardClient` is the `board_inspect` verb, unchanged; selection is fail-closed."""

    def test_board_client_for_defaults_to_local(self):
        native = FakeBoard()
        for plan in ({}, {"board": {"enabled": True}},
                     {"board": {"enabled": True, "backend": "local_orca"}}):
            client = board_client_for(plan, native)
            self.assertIsInstance(client, LocalOrcaBoardClient)
            self.assertIs(client._native, native)

    def test_board_client_for_remote_http_requires_trial_and_token(self):
        # `remote_http` is a real backend since C1 (#665): it refuses fail-closed on a
        # plan missing `trialId`, and on an unreadable token file — never a local
        # fallback. The happy path lives in test_peer_remote_board.
        with self.assertRaises(Refusal) as raised:
            board_client_for({"board": {"enabled": True, "backend": "remote_http",
                                        "remote": BOARD_REMOTE}}, FakeBoard())
        self.assertEqual(raised.exception.code, "peer_plan_invalid")
        with self.assertRaises(Refusal) as raised:
            board_client_for({"trialId": "trial-x",
                              "board": {"enabled": True, "backend": "remote_http",
                                        "remote": BOARD_REMOTE}}, FakeBoard())
        self.assertEqual(raised.exception.code, "peer_board_token_invalid")

    def test_board_client_for_refuses_unknown_backend(self):
        with self.assertRaises(Refusal) as raised:
            board_client_for({"board": {"enabled": True, "backend": "magic"}},
                             FakeBoard())
        self.assertEqual(raised.exception.code, "peer_plan_invalid")

    def test_as_board_client_passes_a_client_through(self):
        native = FakeBoard()
        client = LocalOrcaBoardClient(native)
        self.assertIs(as_board_client(client), client)
        self.assertIsInstance(as_board_client(native), LocalOrcaBoardClient)

    def test_list_read_inspect_match_the_native_verb(self):
        board = FakeBoard()
        board.add("claim body", tags=("claim",))
        board.add("free-form body", tags=(), title="note")
        client = LocalOrcaBoardClient(board)

        raw = board.board_inspect("run_1", limit=50)
        page = client.list("run_1", limit=50)
        self.assertEqual(page, raw["page"])
        self.assertEqual(client.list("run_1", tag="claim", limit=50)["posts"],
                         board.board_inspect("run_1", tag="claim",
                                             limit=50)["page"]["posts"])

        post_id = board.posts[0]["postId"]
        self.assertEqual(client.read("run_1", post_id), board.posts[0])
        self.assertEqual(client.inspect("run_1", post=post_id),
                         {"post": board.posts[0]})
        self.assertIsNone(client.read("run_1", "post_absent"))

    def test_snapshot_compiles_the_same_posts_in_order(self):
        board = FakeBoard()
        board.add("first", tags=("fact",))
        board.add("second", tags=("observed",))
        board.add("uncontrolled", tags=(), title="chat")
        client = LocalOrcaBoardClient(board)
        now = datetime(2026, 12, 28, tzinfo=timezone.utc)
        gaps = []
        text = client.snapshot("run_1", max_bytes=4096, now=now, gaps=gaps)
        expected = board_client_module.board_protocol.compile_onboarding_snapshot(
            posts=board.posts[:2], max_bytes=4096, now=now)
        self.assertEqual(text, expected)
        self.assertEqual(gaps, [])

    def test_snapshot_reports_read_gaps_and_stays_bounded(self):
        class FlakyBoard(FakeBoard):
            def board_inspect(self, run, *, cursor=None, limit=None, tag=None,
                              post=None):
                if post is not None:
                    raise RuntimeError("detail read failed")
                return super().board_inspect(run, cursor=cursor, limit=limit,
                                             tag=tag, post=post)

        board = FlakyBoard()
        board.add("claim body", tags=("claim",))
        gaps = []
        text = LocalOrcaBoardClient(board).snapshot("run_1", max_bytes=4096,
                                                    gaps=gaps)
        self.assertTrue(text is not None)
        self.assertEqual([gap["event"] for gap in gaps], ["cold_start_board_gap"])
        self.assertEqual(gaps[0]["kwargs"]["postId"], "post_1")


class ExternalIntegrationGateTest(unittest.TestCase):
    """`integration.mode: "external"` means the node never starts local `integrator.py`."""

    def _enabled(self, integration):
        scheduler = types.SimpleNamespace(plan={"integration": integration})
        return scheduler_module.Scheduler._integration_enabled(scheduler)

    def test_external_mode_disables_the_local_integrator(self):
        self.assertFalse(self._enabled({"enabled": True, "mode": "external"}))
        self.assertTrue(self._enabled({"enabled": True, "mode": "local"}))
        self.assertTrue(self._enabled({"enabled": True}))
        self.assertFalse(self._enabled({"enabled": False}))
        self.assertFalse(self._enabled({}))

    @staticmethod
    def _bare_scheduler(integration, **attrs):
        scheduler = types.SimpleNamespace(plan={"integration": integration}, **attrs)
        scheduler._integration_enabled = types.MethodType(
            scheduler_module.Scheduler._integration_enabled, scheduler)
        return scheduler

    def test_service_integrator_never_starts_a_thread_for_external(self):
        # Eligible Run ids are present, so the only thing standing between this plan and a
        # local integrator thread is the mode gate — make any thread start a hard failure.
        scheduler = self._bare_scheduler(
            {"enabled": True, "mode": "external"},
            _integrator_halt=threading.Event(), _integrator_thread=None,
            _integrator_run_ids={"run_1"})
        with mock.patch.object(scheduler_module.threading, "Thread",
                               side_effect=AssertionError("local integrator started")):
            scheduler_module.Scheduler._service_integrator(scheduler, None)
        self.assertIsNone(scheduler._integrator_thread)

    def test_drain_integration_is_a_noop_for_external(self):
        scheduler = self._bare_scheduler({"enabled": True, "mode": "external"})
        self.assertTrue(
            scheduler_module.Scheduler._drain_integration(scheduler, None))

    def test_integrator_refuses_a_remote_board_plan(self):
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp) / "state"
            plan = {"trialId": "trial-multi",
                    "integration": dict(INTEGRATION),
                    "board": {"enabled": True, "backend": "remote_http",
                              "remote": BOARD_REMOTE}}
            # BOARD_REMOTE.tokenFile does not exist here: the remote client refuses
            # before the Integrator touches the journal — no local fallback.
            with self.assertRaises(Refusal) as raised:
                Integrator(state, plan, FakeBoard(), "run_1")
            self.assertEqual(raised.exception.code,
                             "peer_board_token_invalid")

    def test_scheduler_run_refuses_remote_board_before_local_effects(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            plan_path = root / "plan.json"
            plan_path.write_text(json.dumps(v2_document(
                board={"enabled": True, "backend": "remote_http",
                       "remote": BOARD_REMOTE})) + "\n", encoding="utf-8")
            state = root / "state"
            scheduler = scheduler_module.Scheduler(
                plan_path=plan_path, state_dir=state, launch_id="launch-1",
                control_plane_url=scheduler_module.NATIVE_CONTROL_PLANE,
                bearer_file=None, archive_dir=root / "archive",
                native=FakeBoard(), supervisor=None, provisioner=None,
                evaluator=None)
            with self.assertRaises(Refusal) as raised:
                scheduler.run()
            # remote_http is real since C1: the pinned tokenFile is absent, so the
            # client build refuses — still before open_journal, still no local fallback.
            self.assertEqual(raised.exception.code,
                             "peer_board_token_invalid")
            # The refusal lands before open_journal: no journal, no state dir contents.
            self.assertFalse(state.exists() and any(state.iterdir()))


class CenterContractGateTest(unittest.TestCase):
    """§4.2: center payloads name logical ids only — the static gate C1+ reuses."""

    def test_logical_ids_and_ordinary_fields_pass(self):
        payload = {"trialId": "trial-1", "nodeId": "node-a", "slotId": "slot-0",
                   "generation": 3, "branch": "peer/x", "headSha": "a" * 40,
                   "note": "relative/path ok", "url": "https://example.com/x",
                   "nested": [{"attempt": 1, "valid": True}]}
        self.assertIs(center_contract.assert_center_contract(payload), payload)

    def test_executor_private_fields_refused_at_any_depth(self):
        for payload in ({"terminalHandle": "term_1"},
                        {"outer": {"worktreeId": "repo::/w"}},
                        {"orcadSession": "sess"},
                        {"list": [{"ORCAD_token": "x"}]}):
            with self.subTest(payload=payload):
                with self.assertRaises(Refusal) as raised:
                    center_contract.assert_center_contract(payload)
                self.assertEqual(raised.exception.details.get("reason"),
                                 "executor_private_field")

    def test_unknown_identifier_keys_refused(self):
        for key in ("postId", "dispatchId", "request_id", "id", "parentID"):
            with self.subTest(key=key):
                with self.assertRaises(Refusal) as raised:
                    center_contract.assert_center_contract({key: "x"})
                self.assertEqual(raised.exception.details.get("reason"),
                                 "unknown_logical_id")

    def test_host_absolute_paths_refused_as_values(self):
        for value in ("/srv/work", "C:\\work\\repo", "\\\\nas\\share",
                      "/private/tmp/x"):
            with self.subTest(value=value):
                with self.assertRaises(Refusal) as raised:
                    center_contract.assert_center_contract({"path": value})
                self.assertEqual(raised.exception.details.get("reason"),
                                 "host_absolute_path")

    def test_host_absolute_paths_refused_as_keys(self):
        # Path-keyed maps are how a host-local address leaks without ever being a value.
        for payload in ({"/srv/work": {"ok": True}},
                        {"outer": {"/etc/passwd": "y"}},
                        {"nested": [{"C:\\work": 1}]}):
            with self.subTest(payload=payload):
                with self.assertRaises(Refusal) as raised:
                    center_contract.assert_center_contract(payload)
                self.assertEqual(raised.exception.details.get("reason"),
                                 "host_absolute_path")

    def test_non_string_and_relative_values_pass(self):
        center_contract.assert_center_contract(
            {"count": 3, "ok": True, "nothing": None,
             "rel": "work/trees/x", "items": [1, "two", {"k": "v"}]})


if __name__ == "__main__":
    unittest.main()
