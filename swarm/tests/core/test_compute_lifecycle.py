"""Run/Worktree ownership query and closeout auto-reclaim for compute sessions.

Issue #743 Phase 4: `compute_lifecycle.py` is the swarm-side half of the compute
platform lifecycle — it resolves the caller's owner context, finds the live
sessions an owner still holds (including `!released` zombie/error records the
ownership store counts as active), and releases everything not marked
`keepAlive`. These tests pin the matching rules and the keepAlive exemption;
the Orca CLI boundary is always injected, never executed.
"""

import io
import json
import os
import subprocess
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest.mock import patch

import compute_lifecycle as lifecycle

WORKTREE = "repo-1::/workspace/example"
RUN = "run_abc123"


def envelope(result):
    return json.dumps({"id": "r1", "ok": True, "result": result}).encode()


def session(session_id, *, provider="colab", state="running", owner=None,
            keep_alive=None, released=False):
    return {
        "id": session_id,
        "provider": provider,
        "providerSessionId": session_id.split(":", 1)[-1],
        "state": state,
        "keepAlive": keep_alive,
        "released": released,
        "owner": owner or {},
    }


class OwnerContextTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.env_patch = patch.dict(os.environ, {}, clear=False)
        self.env_patch.start()
        self.addCleanup(self.env_patch.stop)
        for key in ("ORCA_WORKTREE_ID", "ORCA_RUN_ID", "ORCA_TASK_ID",
                    "ORCA_TERMINAL_HANDLE", "ORCA_CLI_COMMAND"):
            os.environ.pop(key, None)

    def test_env_supplies_all_three_fields(self):
        os.environ.update({
            "ORCA_WORKTREE_ID": f"  {WORKTREE}  ",
            "ORCA_RUN_ID": RUN,
            "ORCA_TASK_ID": "task_1",
        })
        self.assertEqual(lifecycle.owner_context(),
                         {"worktreeId": WORKTREE, "runId": RUN, "taskId": "task_1"})

    def test_run_falls_back_to_run_current(self):
        os.environ["ORCA_TERMINAL_HANDLE"] = "term_worker"
        calls = []

        def runner(argv):
            calls.append(argv)
            return envelope({"run": {"id": RUN}, "coordinatorPolicy": None})

        owner = lifecycle.owner_context(runner=runner)
        self.assertEqual(owner["runId"], RUN)
        self.assertEqual(calls, [["orca", "orchestration", "run-current",
                                  "--from", "term_worker", "--json"]])

    def test_run_current_failure_and_missing_handle_omit_run(self):
        self.assertEqual(lifecycle.owner_context(), {})
        os.environ["ORCA_TERMINAL_HANDLE"] = "term_worker"

        def runner(argv):
            raise subprocess.CalledProcessError(1, argv)

        self.assertEqual(lifecycle.owner_context(runner=runner), {})

    def test_explicit_run_env_beats_run_current(self):
        os.environ.update({"ORCA_TERMINAL_HANDLE": "term_worker",
                           "ORCA_RUN_ID": "run_env"})

        def runner(argv):
            raise AssertionError("run-current must not be called")

        self.assertEqual(lifecycle.owner_context(runner=runner)["runId"], "run_env")


class OwnershipFileTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.base = Path(self.tmp.name)

    def write_ownership(self, sessions):
        path = self.base / "ownership.json"
        path.write_text(json.dumps({"version": 1, "sessions": sessions}))
        return str(path)

    def record(self, session_id, **overrides):
        record = {
            "sessionId": session_id,
            "provider": "colab",
            "providerSessionId": "raw-name",
            "state": "running",
            "owner": {"runId": RUN, "worktreeId": WORKTREE},
            "createdAt": "2026-01-01T00:00:00Z",
            "released": False,
        }
        record.update(overrides)
        return record

    def test_missing_file_is_empty_not_an_error(self):
        self.assertEqual(lifecycle.load_ownership(str(self.base / "none.json")), {})

    def test_corrupt_file_fails_closed(self):
        path = self.base / "ownership.json"
        path.write_text("{not json")
        with self.assertRaises(ValueError):
            lifecycle.load_ownership(str(path))
        path.write_text(json.dumps({"version": 2, "sessions": {}}))
        with self.assertRaises(ValueError):
            lifecycle.load_ownership(str(path))

    def test_unreleased_zombie_record_stays_a_candidate(self):
        path = self.write_ownership({
            "colab:raw-name": self.record("colab:raw-name", state="zombie")})
        sessions = lifecycle.list_sessions(ownership_path=path,
                                           runner=lambda argv: envelope([]))
        matched = lifecycle.owned_sessions(sessions, {"runId": RUN})
        self.assertEqual([s["id"] for s in matched], ["colab:raw-name"])

    def test_released_record_is_not_a_candidate(self):
        path = self.write_ownership({
            "colab:raw-name": self.record("colab:raw-name", released=True)})
        sessions = lifecycle.list_sessions(ownership_path=path,
                                           runner=lambda argv: envelope([]))
        self.assertEqual(lifecycle.owned_sessions(sessions, {"runId": RUN}), [])


class MatchingTests(unittest.TestCase):
    def test_worktree_matches_across_id_prefixes(self):
        self.assertTrue(lifecycle.worktree_matches(
            "2ee62727-849b::/workspace/example", "repo-1::/workspace/example"))
        self.assertTrue(lifecycle.worktree_matches(WORKTREE, WORKTREE))
        self.assertFalse(lifecycle.worktree_matches(
            "repo-1::/workspace/other", WORKTREE))
        self.assertFalse(lifecycle.worktree_matches(None, WORKTREE))

    def test_worktree_matches_bare_absolute_path(self):
        self.assertTrue(lifecycle.worktree_matches(
            "2ee62727-849b::/workspace/example", "/workspace/example"))
        self.assertTrue(lifecycle.worktree_matches(
            "/workspace/example", "/workspace/example/"))
        self.assertFalse(lifecycle.worktree_matches(
            "repo-1::/workspace/other", "/workspace/example"))

    def test_owner_matches_requires_every_wanted_criterion(self):
        owner = {"runId": RUN, "worktreeId": WORKTREE}
        self.assertTrue(lifecycle.owner_matches(owner, owner))
        self.assertTrue(lifecycle.owner_matches(owner, {"runId": RUN}))
        self.assertFalse(lifecycle.owner_matches(owner, {"runId": "run_other"}))
        # A session missing the wanted worktreeId must not match on runId alone.
        self.assertFalse(lifecycle.owner_matches({"runId": RUN}, owner))
        self.assertFalse(lifecycle.owner_matches(owner, {}))

    def test_owned_sessions_filters_state_owner_and_keepalive_bucket(self):
        items = [
            session("colab:a", owner={"runId": RUN}),
            session("colab:b", owner={"runId": RUN}, keep_alive=True),
            session("colab:c", owner={"runId": "run_other"}),
            session("colab:d", owner={"runId": RUN}, state="stopped"),
            session("colab:e", owner={"runId": RUN}, released=True),
            session("colab:f", state="running"),  # no owner at all
        ]
        plan = lifecycle.plan_reclaim(items, {"runId": RUN})
        self.assertEqual([i["id"] for i in plan["release"]], ["colab:a"])
        self.assertEqual([i["id"] for i in plan["keep"]], ["colab:b"])


class ReclaimTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.base = Path(self.tmp.name)
        env_patch = patch.dict(os.environ, {}, clear=False)
        env_patch.start()
        self.addCleanup(env_patch.stop)
        os.environ.pop("ORCA_CLI_COMMAND", None)
        self.sessions = [
            session("colab:a", owner={"runId": RUN}),
            session("colab:b", owner={"runId": RUN}, keep_alive=True),
            session("colab:c", owner={"runId": "run_other"}),
        ]

    def test_dry_run_reports_plan_without_calling_down(self):
        def runner(argv):
            raise AssertionError(f"unexpected orca call: {argv}")

        report = lifecycle.reclaim({"runId": RUN}, runner=runner,
                                   dry_run=True, sessions=self.sessions)
        self.assertTrue(report["ok"])
        self.assertEqual(report["dry_run"], True)
        self.assertEqual([r["session"] for r in report["release"]], ["colab:a"])
        self.assertEqual([k["session"] for k in report["keepAlive"]], ["colab:b"])
        self.assertEqual(report["results"], [])

    def test_reclaim_releases_non_keepalive_with_provider_flag(self):
        calls = []

        def runner(argv):
            calls.append(argv)
            if argv[1:3] == ["compute", "down"]:
                return envelope({"released": True, "state": "stopped"})
            raise AssertionError(f"unexpected orca call: {argv}")

        report = lifecycle.reclaim({"runId": RUN}, runner=runner,
                                   sessions=self.sessions)
        self.assertTrue(report["ok"])
        self.assertEqual(report["unreleased"], [])
        self.assertEqual(calls, [["orca", "compute", "down", "--session",
                                  "colab:a", "--provider", "colab", "--json"]])

    def test_unconfirmed_release_blocks(self):
        def runner(argv):
            if argv[1:3] == ["compute", "down"]:
                return envelope({"released": False})
            raise AssertionError(f"unexpected orca call: {argv}")

        report = lifecycle.reclaim({"runId": RUN}, runner=runner,
                                   sessions=self.sessions)
        self.assertFalse(report["ok"])
        self.assertEqual(report["unreleased"], ["colab:a"])
        self.assertEqual(report["results"][0]["error"], "release_unconfirmed")

    def test_down_transport_error_is_unreleased_not_a_crash(self):
        def runner(argv):
            if argv[1:3] == ["compute", "down"]:
                raise subprocess.TimeoutExpired(argv, 300)
            raise AssertionError(f"unexpected orca call: {argv}")

        report = lifecycle.reclaim({"runId": RUN}, runner=runner,
                                   sessions=self.sessions)
        self.assertFalse(report["ok"])
        self.assertIn("TimeoutExpired", report["results"][0]["error"])

    def test_main_reclaim_exit_codes(self):
        ownership = self.base / "ownership.json"
        ownership.write_text(json.dumps({"version": 1, "sessions": {}}))

        # main() has no runner parameter, so tests drive reclaim() for behaviour
        # and patch the module boundary for the exit-code contract.
        with patch.object(lifecycle, "list_sessions",
                          return_value=self.sessions), \
             patch.object(lifecycle, "_down_one",
                          return_value={"session": "colab:a", "released": True}):
            out = io.StringIO()
            with redirect_stdout(out):
                code = lifecycle.main(["reclaim", "--run", RUN,
                                       "--ownership", str(ownership)])
            self.assertEqual(code, 0)
            payload = json.loads(out.getvalue())
            self.assertTrue(payload["ok"])
            self.assertEqual(payload["unreleased"], [])

        with patch.object(lifecycle, "list_sessions",
                          return_value=self.sessions), \
             patch.object(lifecycle, "_down_one",
                          return_value={"session": "colab:a", "released": False,
                                        "error": "release_unconfirmed"}):
            out = io.StringIO()
            with redirect_stdout(out):
                code = lifecycle.main(["reclaim", "--run", RUN,
                                       "--ownership", str(ownership)])
            self.assertEqual(code, 1)
            self.assertFalse(json.loads(out.getvalue())["ok"])

    def test_main_falls_back_to_owner_context_without_flags(self):
        # `reclaim` with no --run/--worktree/--task resolves the caller context,
        # the same lookup `compute up` uses for owner auto-injection.
        ownership = self.base / "ownership.json"
        ownership.write_text(json.dumps({"version": 1, "sessions": {}}))
        with patch.object(lifecycle, "owner_context",
                          return_value={"runId": RUN}), \
             patch.object(lifecycle, "list_sessions",
                          return_value=self.sessions) as listed, \
             patch.object(lifecycle, "_down_one",
                          return_value={"session": "colab:a", "released": True}):
            out = io.StringIO()
            with redirect_stdout(out):
                code = lifecycle.main(["reclaim", "--dry-run",
                                       "--ownership", str(ownership)])
            self.assertEqual(code, 0)
            payload = json.loads(out.getvalue())
            self.assertEqual(payload["owner"], {"runId": RUN})
            self.assertEqual(payload["matched"], 2)
            listed.assert_called_once()

        # No flags and no resolvable context is a contract error, not a silent no-op.
        with patch.object(lifecycle, "owner_context", return_value={}):
            err = io.StringIO()
            with redirect_stderr(err):
                code = lifecycle.main(["reclaim",
                                       "--ownership", str(ownership)])
            self.assertEqual(code, 2)
            self.assertIn("reclaim_owner_required", err.getvalue())

    def test_reclaim_requires_an_owner_criterion(self):
        with self.assertRaises(ValueError):
            lifecycle.reclaim({}, sessions=self.sessions)


if __name__ == "__main__":
    unittest.main()
