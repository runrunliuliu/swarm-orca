"""The native adapter: argv shapes, envelope parsing and the difference between refused/unknown."""

import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

from peer_swarm.errors import Refusal
from peer_swarm.native import (NativeClient, NativeOutcomeUnknown, NativeRefusal,
                               read_bearer)
from peer_swarm.supervisor import TerminalSupervisor

import peer_board_block_fixture as block_fixture


class EnvelopeTest(unittest.TestCase):
    def client(self, **answers):
        calls = []

        def runner(argv, timeout):
            calls.append((argv, timeout))
            return answers[argv[1]] if argv[1] in answers else answers["default"]

        return NativeClient("orca", runner=runner), calls

    def test_success_returns_the_result_payload(self):
        client, calls = self.client(default=(0, json.dumps(
            {"ok": True, "result": {"run": {"id": "run-1"}}}), ""))
        self.assertEqual(client.run_show("run-1"), {"run": {"id": "run-1"}})
        self.assertEqual(calls[0][0],
                         ["orca", "orchestration", "run-show", "--id", "run-1", "--json"])

    def test_an_error_envelope_is_a_typed_refusal_not_a_transport_failure(self):
        client, _ = self.client(default=(1, json.dumps(
            {"ok": False, "error": {"code": "strict_coordinator_required",
                                    "message": "no owner proof", "data": {"run": "r"}}}), ""))
        with self.assertRaises(NativeRefusal) as raised:
            client.worker_stop("d-1")
        self.assertEqual(raised.exception.code, "strict_coordinator_required")
        self.assertEqual(raised.exception.details.get("run"), "r")

    def test_exit_one_with_a_result_is_a_structured_failure_not_an_unknown(self):
        # `worker-start` exits 1 for state != ready while still returning the dispatch id.
        client, _ = self.client(default=(1, json.dumps(
            {"ok": True, "result": {"dispatchId": "d-1", "state": "failed",
                                    "failedStage": "setup"}}), ""))
        result = client.worker_start(prompt="p", worktree="path:/w", agent="trae",
                                     run="r", member="m", title="t")
        self.assertEqual(result["dispatchId"], "d-1")
        self.assertEqual(result["state"], "failed")

    def test_an_unparsable_answer_is_an_unknown_effect(self):
        client, _ = self.client(default=(1, "", "boom"))
        with self.assertRaises(NativeOutcomeUnknown) as raised:
            client.worker_stop("d-1")
        self.assertEqual(raised.exception.code, "peer_native_outcome_unknown")

    def test_a_timeout_is_an_unknown_effect(self):
        def runner(_argv, _timeout):
            raise subprocess.TimeoutExpired("orca", 1)

        with self.assertRaises(NativeOutcomeUnknown):
            NativeClient("orca", runner=runner).worker_stop("d-1")

    def test_a_keepalive_before_the_envelope_does_not_hide_it(self):
        client, _ = self.client(default=(0,
                                         '{"_keepalive":true}\n{"ok":true,"result":{"x":1}}\n', ""))
        self.assertEqual(client.status(), {"x": 1})

    def test_a_path_as_runtime_cli_is_refused(self):
        with self.assertRaises(Refusal) as raised:
            NativeClient("/usr/bin/orca")
        self.assertEqual(raised.exception.details.get("reason"), "executable_name_required")

    def test_owner_loss_codes_are_named_by_the_adapter(self):
        from peer_swarm.native import OWNER_LOSS_CODES
        self.assertIn("strict_coordinator_required", OWNER_LOSS_CODES)
        self.assertIn("controller_identity_unrecoverable", OWNER_LOSS_CODES)


class ArgvTest(unittest.TestCase):
    def setUp(self):
        self.calls = []

        def runner(argv, timeout):
            self.calls.append(argv)
            return 0, json.dumps({"ok": True, "result": {}}), ""

        self.client = NativeClient("orca", runner=runner)

    def test_controller_terminal_create_names_no_shell_and_one_program(self):
        self.client.terminal_create_controller(command="/abs/controller.sh",
                                               title="trial/team", worktree="path:/w")
        argv = self.calls[-1]
        self.assertEqual(argv[:6], ["orca", "terminal", "create", "--controller",
                                    "--command", "/abs/controller.sh"])
        self.assertIn("--worktree", argv)
        self.assertNotIn("--agent", argv)

    def test_worker_start_carries_no_owner_handle(self):
        self.client.worker_start(prompt="task", worktree="path:/w", agent="trae",
                                 run="run-1", member="peer-1", title="t/peer-1")
        argv = self.calls[-1]
        self.assertIn("--run", argv)
        self.assertNotIn("--from", argv)
        self.assertEqual(argv[argv.index("--spec") + 1], "task")

    def test_worker_start_carries_the_canonical_board_block_byte_for_byte(self):
        # The last hop of the documented delivery path: the exact block a plan author pastes must reach
        # the CLI as one `--spec` argument, with no trimming, re-wrapping or shell quoting. The plan
        # hash proves which text was pinned; this proves the adapter does not alter it.
        prompt = "Summarise the repository.\n\n" + block_fixture.block_text()
        self.client.worker_start(prompt=prompt, worktree="path:/w", agent="trae",
                                 run="run-1", member="peer-1", title="t/peer-1")
        argv = self.calls[-1]
        self.assertEqual(argv[argv.index("--spec") + 1], prompt)
        self.assertEqual(argv.count("--spec"), 1)
        self.assertFalse(any(arg.startswith("--spec=") for arg in argv))

    def test_worker_start_forwards_the_pinned_launch_options(self):
        # #169: the CLI accepts `--model`/`--effort`/`--backend-variant`, so a plan that pins them
        # must reach it. Dropping one here starts the host default under a plan that said otherwise.
        self.client.worker_start(prompt="task", worktree="path:/w", agent="trae",
                                 run="run-1", member="peer-1", title="t/peer-1",
                                 model="gpt-5.6-sol", effort="high",
                                 backend_variant="max")
        argv = self.calls[-1]
        self.assertEqual(argv[argv.index("--model") + 1], "gpt-5.6-sol")
        self.assertEqual(argv[argv.index("--effort") + 1], "high")
        self.assertEqual(argv[argv.index("--backend-variant") + 1], "max")
        self.assertEqual(argv[argv.index("--agent") + 1], "trae")

    def test_worker_start_omits_an_option_the_plan_did_not_pin(self):
        self.client.worker_start(prompt="task", worktree="path:/w", agent="codex",
                                 run="run-1", member="peer-1", title="t/peer-1")
        argv = self.calls[-1]
        for flag in ("--model", "--effort", "--backend-variant"):
            self.assertNotIn(flag, argv)

    def test_worker_start_refuses_effort_or_backend_without_a_model(self):
        for extra in ({"effort": "high"}, {"backend_variant": "max"}):
            with self.assertRaises(Refusal) as raised:
                self.client.worker_start(prompt="task", worktree="path:/w", agent="trae",
                                         run="run-1", member="peer-1", title="t/peer-1",
                                         **extra)
            self.assertEqual(raised.exception.details.get("reason"), "model_required")
        # Refused before the CLI is spawned: nothing was asked of the runtime.
        self.assertEqual(self.calls, [])

    def test_terminal_close_returns_the_stop_receipt_not_the_envelope(self):
        # The scheduler's reclaim needs `ptyKilled`; reading it off `{close: {...}}` would report
        # every successful close as an unproven stop and retry the teardown forever.
        self.client = NativeClient(
            "orca",
            runner=lambda argv, timeout: (0, json.dumps({
                "ok": True, "result": {"close": {"handle": "t-1", "ptyKilled": True}}}), ""))
        receipt = self.client.terminal_close("t-1")
        self.assertEqual(receipt, {"handle": "t-1", "ptyKilled": True})

    def test_run_create_is_granted_and_strict(self):
        self.client.run_create_granted(objective="o", grant="g-1")
        argv = self.calls[-1]
        self.assertIn("--strict-coordinator", argv)
        self.assertEqual(argv[argv.index("--grant") + 1], "g-1")

    def test_check_reads_the_run_inbox_and_can_ack_the_prior_batch(self):
        self.client.check_run("run-1")
        self.assertEqual(self.calls[-1],
                         ["orca", "orchestration", "check", "--run", "run-1", "--json"])
        self.client.check_run("run-1", ack="del-1")
        argv = self.calls[-1]
        self.assertIn("--ack", argv)
        self.assertEqual(argv[argv.index("--ack") + 1], "del-1")
        # No `--wait`: this is the controller's bounded poll, not a blocking wait that would
        # postpone its own cutoff enforcement.
        self.assertNotIn("--wait", argv)


class WorktreeIdentityTest(unittest.TestCase):
    """The readiness read answers "indexed yet, and as what?" — never a retry or a false ready."""

    def client(self, answer):
        calls = []

        def runner(argv, timeout):
            calls.append((argv, timeout))
            return answer

        return NativeClient("orca", runner=runner, timeout=120.0), calls

    def result(self, **worktree):
        return 0, json.dumps({"ok": True, "result": {"worktree": worktree}}), ""

    def test_the_remaining_budget_becomes_the_transport_timeout(self):
        client, calls = self.client(self.result(id="repo::/w", repoId="repo", path="/w"))
        client.worktree_identity("path:/w", timeout=12.5)
        self.assertEqual(calls[0][0],
                         ["orca", "worktree", "show", "--worktree", "path:/w", "--json"])
        # Not the client's 120 s default: a probe may not outlive the caller's remaining budget.
        self.assertEqual(calls[0][1], 12.5)

    def test_it_returns_the_full_id_selector_it_verified(self):
        client, _ = self.client(self.result(id="repo::/w", repoId="repo", path="/w"))
        self.assertEqual(client.worktree_identity("path:/w"),
                         {"id": "repo::/w", "path": "/w", "selector": "id:repo::/w"})

    def test_absent_or_malformed_results_are_not_readiness(self):
        answers = [
            (0, json.dumps({"ok": True, "result": None}), ""),
            (0, json.dumps({"ok": True, "result": {}}), ""),
            (0, json.dumps({"ok": True, "result": {"worktree": None}}), ""),
            (0, json.dumps({"ok": True, "result": {"worktree": {}}}), ""),
            self.result(id="repo::/w"),                          # no path
            self.result(path="/w"),                              # no id
            self.result(id="/w", path="/w"),                    # bare id, no repo
            self.result(id="repo::/w", path="/elsewhere"),      # id disagrees with path
            self.result(id="repo::/w", repoId="other", path="/w"),
        ]
        for answer in answers:
            with self.subTest(answer=answer[1]):
                client, _ = self.client(answer)
                self.assertIsNone(client.worktree_identity("path:/w"))

    def test_a_result_for_a_different_path_is_not_readiness(self):
        client, _ = self.client(self.result(id="repo::/other", repoId="repo", path="/other"))
        self.assertIsNone(client.worktree_identity("path:/w"))

    def test_a_symlinked_spelling_of_the_same_directory_is_the_same_worktree(self):
        root = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, root)
        real = root / "wt"
        real.mkdir()
        link = root / "link"
        os.symlink(real, link)
        client, _ = self.client(self.result(id="repo::%s" % real, repoId="repo",
                                            path=str(real)))
        identity = client.worktree_identity("path:%s" % link)
        self.assertIsNotNone(identity)
        self.assertEqual(identity["selector"], "id:repo::%s" % real)

    def test_not_indexed_yet_is_not_ready_not_an_error(self):
        # Issue #173: the runtime answers `selector_not_found` until its asynchronous scan catches
        # up, so that answer is "not yet" rather than an error.
        client, _ = self.client((1, json.dumps({"ok": False, "error": {
            "code": "selector_not_found", "message": "selector_not_found"}}), ""))
        self.assertIsNone(client.worktree_identity("path:/w"))

    def test_another_refusal_is_raised_instead_of_retried(self):
        client, _ = self.client((1, json.dumps({"ok": False, "error": {
            "code": "selector_ambiguous", "message": "selector_ambiguous"}}), ""))
        with self.assertRaises(NativeRefusal) as raised:
            client.worktree_identity("path:/w")
        self.assertEqual(raised.exception.code, "selector_ambiguous")

    def test_an_unanswered_read_is_not_evidence_of_readiness(self):
        def runner(_argv, _timeout):
            raise subprocess.TimeoutExpired("orca", 1)

        self.assertIsNone(NativeClient("orca", runner=runner).worktree_identity("path:/w"))


class BearerTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()

    def write(self, mode):
        target = self.root / "bearer"
        target.write_text("token-that-must-not-be-returned\n", encoding="utf-8")
        os.chmod(target, mode)
        return target

    def test_a_private_bearer_returns_only_a_fingerprint(self):
        target = self.write(0o600)
        result = read_bearer(target)
        self.assertEqual(set(result), {"path", "sha256", "bytes"})
        self.assertNotIn("token", json.dumps(result))

    def test_a_readable_bearer_is_refused(self):
        target = self.write(0o644)
        with self.assertRaises(Refusal) as raised:
            read_bearer(target)
        self.assertEqual(raised.exception.details.get("reason"),
                         "bearer_must_not_be_group_or_world_readable")


class TerminalSupervisorTest(unittest.TestCase):
    def test_a_missing_terminal_handle_is_an_unknown_outcome_not_a_refusal(self):
        # A plain refusal would tell the scheduler no terminal exists and release the reservation
        # while a controller could still be alive.
        class Native:
            def terminal_create_controller(self, *, command, title, worktree):
                return {"terminal": {}}

        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        supervisor = TerminalSupervisor(Native(), state_dir=root)
        with self.assertRaises(NativeOutcomeUnknown) as raised:
            supervisor.start(assignment={"slotId": "slot-00",
                                         "slotDir": str(root / "slots" / "slot-00")},
                             assignment_path=root / "assignment.v1.json",
                             worktree_selector="path:/w", title="trial/group")
        self.assertEqual(raised.exception.code, "peer_controller_start_unknown")


if __name__ == "__main__":
    unittest.main()
