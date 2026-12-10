"""The supervised scheduler entry: the frozen argv, and refusals before any effect."""

import io
import json
import os
from contextlib import redirect_stderr, redirect_stdout
from datetime import datetime, timedelta, timezone
from pathlib import Path
import tempfile
import unittest

import peer_runner


class RunnerEntryTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.work = self.root / "work"
        self.work.mkdir(mode=0o700)
        self.bearer = self.root / "bearer"
        self.bearer.write_text("token\n", encoding="utf-8")
        os.chmod(self.bearer, 0o600)
        self.plan = self.work / "plan.v1.json"
        prompt = "Optimise the kernel."
        document = {
            "schemaVersion": 1, "trialId": "trial-1",
            "task": {"prompt": prompt, "promptSha256": __import__("hashlib").sha256(
                prompt.encode()).hexdigest()},
            "runtime": {"cli": "orca", "agent": "trae", "model": "gpt-5.6-sol"},
            "baseline": {"repo": str(self.work), "baseSha": "a" * 40,
                         "scaffoldSha": "b" * 40},
            "members": [{"memberId": "peer-1", "group": "g0", "order": 0,
                         "grantRef": {"path": str(self.work / "grant.json"),
                                      "sha256": "c" * 64}}],
            "limits": {"maxWorkers": 1, "controllerLimit": 1, "launchSkewMs": 0,
                       "startupTimeoutMs": 1000, "perWorkerDurationMs": 1000,
                       "trialDeadlineAt": (datetime.now(timezone.utc)
                                           + timedelta(hours=1)).isoformat(),
                       "stopGraceMs": 0, "evaluatorDrainMs": 0},
            "budget": {"maxSubmissions": 1},
            "board": {"enabled": True},
            "evaluator": None,
            "selection": {"direction": "maximize",
                          "tieBreak": ["earliestAccepted", "candidateSha256"]},
        }
        self.plan.write_text(json.dumps(document) + "\n", encoding="utf-8")

    def argv(self, **overrides):
        values = {"launch_id": "launch-1", "plan": str(self.plan),
                  "state_dir": str(self.work / ".peer-trial"),
                  "control_plane_url": "http://127.0.0.1:9",
                  "bearer_file": str(self.bearer), "archive_dir": None}
        values.update(overrides)
        argv = ["--launch-id", values["launch_id"], "--plan", values["plan"],
                "--state-dir", values["state_dir"],
                "--control-plane-url", values["control_plane_url"],
                "--bearer-file", values["bearer_file"]]
        if values["archive_dir"]:
            argv += ["--archive-dir", values["archive_dir"]]
        return argv

    def test_the_native_transport_argv_needs_no_url_or_bearer(self):
        args = peer_runner.parse([
            "--launch-id", "launch-1", "--plan", str(self.plan),
            "--state-dir", str(self.work / ".peer-trial"), "--native-control-plane"])
        self.assertTrue(args.native_control_plane)
        self.assertIsNone(args.control_plane_url)
        self.assertIsNone(args.bearer_file)

    def test_a_url_without_its_bearer_is_a_refused_argv(self):
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            code = peer_runner.main(["--launch-id", "launch-1", "--plan", str(self.plan),
                                     "--state-dir", str(self.work / ".peer-trial"),
                                     "--control-plane-url", "http://127.0.0.1:9"])
        self.assertEqual(code, 2)
        payload = json.loads(out.getvalue().strip())
        self.assertEqual(payload["error"], "peer_argv_invalid")
        self.assertIn("must be supplied together", payload["diagnostic"])

    def test_the_frozen_argv_parses(self):
        args = peer_runner.parse(self.argv())
        self.assertEqual(args.launch_id, "launch-1")
        self.assertEqual(args.poll_seconds, 5.0)
        # The bridge argv carries no readiness budget, so the default has to be usable as-is: the
        # first launch into a fresh working directory depends on it (issue #173).
        self.assertEqual(args.worktree_ready_timeout, 300.0)

    def test_a_missing_archive_root_is_refused_before_any_effect(self):
        code = peer_runner.main(self.argv())
        self.assertEqual(code, 1)
        self.assertFalse((self.work / ".peer-trial" / "journal.v1.jsonl").exists())

    def test_an_unreadable_plan_is_refused(self):
        code = peer_runner.main(self.argv(plan=str(self.work / "missing.json")))
        self.assertEqual(code, 1)

    def run_capturing(self, argv):
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            code = peer_runner.main(argv)
        return code, out.getvalue(), err.getvalue()

    def test_a_refusal_reaches_both_streams_as_one_json_line(self):
        # Why stderr too: the supervisor's log is the only place a refusal survives, and a report
        # written to stdout alone once left a 0-byte scheduler.log and a silent exit.
        code, out, err = self.run_capturing(self.argv())
        self.assertEqual(code, 1)
        line = out.strip()
        self.assertEqual(json.loads(line)["error"], "peer_archive_unconfigured")
        self.assertEqual(err.strip(), line)
        self.assertEqual(len(err.strip().splitlines()), 1)

    def test_an_unreadable_input_reaches_both_streams(self):
        code, out, err = self.run_capturing(self.argv(plan=str(self.work / "missing.json")))
        self.assertEqual(code, 1)
        payload = json.loads(out.strip())
        self.assertEqual(payload["error"], "peer_input_unreadable")
        # The structured half is an enum; the OS message (which names a host path) is local only.
        self.assertEqual(payload["details"], {"reason": "not_found"})
        self.assertIn(str(self.work / "missing.json"), payload["diagnostic"])
        self.assertEqual(err.strip(), out.strip())

    def test_a_malformed_plan_document_is_a_structured_refusal(self):
        # Why: a JSONDecodeError used to escape as a traceback, leaving both structured streams
        # empty and `peerStatus` at unknown. The input is at fault, so it is a refusal with a code.
        self.plan.write_bytes(b"{broken")
        code, out, err = self.run_capturing(self.argv())
        self.assertEqual(code, 1)
        payload = json.loads(out.strip())
        self.assertEqual(payload["error"], "peer_plan_invalid")
        self.assertEqual(payload["details"], {"field": "planFile", "reason": "not_json"})
        self.assertEqual(err.strip(), out.strip())
        self.assertFalse((self.work / ".peer-trial" / "journal.v1.jsonl").exists())

    def test_an_invalid_utf8_plan_document_is_a_structured_refusal(self):
        self.plan.write_bytes(b"{\"trialId\": \"\xff\xfe\"}")
        code, out, err = self.run_capturing(self.argv())
        self.assertEqual(code, 1)
        payload = json.loads(out.strip())
        self.assertEqual(payload["error"], "peer_plan_invalid")
        self.assertEqual(payload["details"], {"field": "planFile", "reason": "not_utf8"})
        self.assertEqual(err.strip(), out.strip())

    def test_a_programming_error_is_not_swallowed_as_bad_input(self):
        # Why: only the two expected decode/parse failures are refusals. A defect inside the Runner
        # must keep crashing instead of being reported as the plan author's mistake.
        from unittest import mock
        with mock.patch.object(peer_runner.json, "loads", side_effect=RuntimeError("boom")):
            with self.assertRaises(RuntimeError):
                peer_runner.main(self.argv())


class UsageRefusalTest(unittest.TestCase):
    """A refused argv is a refusal, not argparse's unclassified exit.

    Why this is its own class: it needs no plan, state directory or bearer — argparse refuses before
    the first effect — and keeping it out of `RunnerEntryTest` stops the inherited evaluator class
    from running the same cases a second time.
    """

    REQUIRED = ["--launch-id", "x", "--plan", "p", "--state-dir", "s",
                "--control-plane-url", "u", "--bearer-file", "b"]

    def run_capturing(self, argv):
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            code = peer_runner.main(argv)
        return code, out.getvalue(), err.getvalue()

    def assert_argv_refusal(self, argv):
        code, out, err = self.run_capturing(argv)
        self.assertEqual(code, 2, "a usage error keeps argparse's exit status")
        payload = json.loads(out.strip())
        self.assertEqual(payload["error"], "peer_argv_invalid")
        self.assertEqual(err.strip(), out.strip())
        self.assertEqual(len(err.strip().splitlines()), 1)
        return payload

    def test_missing_required_arguments_are_a_structured_refusal(self):
        payload = self.assert_argv_refusal([])
        self.assertEqual(payload["details"], {"reason": "missing_required"})
        self.assertIn("--launch-id", payload["diagnostic"])

    def test_the_two_control_plane_forms_are_mutually_exclusive(self):
        payload = self.assert_argv_refusal([*self.REQUIRED, "--native-control-plane"])
        self.assertEqual(payload["details"], {"reason": "usage_error"})
        self.assertIn("not allowed with argument", payload["diagnostic"])

    def test_an_unknown_argument_is_a_structured_refusal(self):
        payload = self.assert_argv_refusal([*self.REQUIRED, "--not-a-flag"])
        self.assertEqual(payload["details"], {"reason": "unexpected_argument"})
        self.assertIn("--not-a-flag", payload["diagnostic"])

    def test_an_argument_value_never_reaches_the_structured_half(self):
        # Why: argparse quotes the whole vector, so echoing `details.reason` would hand an argument
        # value (here a synthetic credential) to every `peerStatus` reader. The raw text is kept for
        # the local 0600 log only.
        payload = self.assert_argv_refusal(
            [*self.REQUIRED, "--api-key", "FAKE_DIAGNOSTIC_SECRET"])
        self.assertEqual(payload["details"], {"reason": "unexpected_argument"})
        self.assertNotIn("FAKE_DIAGNOSTIC_SECRET", json.dumps(payload["details"]))
        self.assertIn("FAKE_DIAGNOSTIC_SECRET", payload["diagnostic"])

    def test_an_invalid_value_is_its_own_reason(self):
        payload = self.assert_argv_refusal([*self.REQUIRED, "--poll-seconds", "not-a-number"])
        self.assertEqual(payload["details"], {"reason": "invalid_value"})
        self.assertNotIn("not-a-number", json.dumps(payload["details"]))

    def test_help_exits_zero_without_a_refusal(self):
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            with self.assertRaises(SystemExit) as raised:
                peer_runner.main(["--help"])
        self.assertEqual(raised.exception.code, 0)
        self.assertIn("usage: peer_runner.py", out.getvalue())
        self.assertEqual(err.getvalue(), "")
        self.assertNotIn("peer_argv_invalid", out.getvalue())


def evaluator_config():
    return {
        "schemaVersion": 1,
        "adapter": {"name": "mls-bench", "version": 1},
        "score": {"direction": "maximize",
                  "tieBreak": ["earliestAccepted", "candidateSha256"]},
        "queue": {"maxOutstandingPerMember": 2, "maxQueueDepth": 8},
        "limits": {"wallSeconds": 60, "cpuSeconds": 30, "memoryBytes": 128 * 1024 * 1024,
                   "outputBytes": 64 * 1024, "threads": 1},
        "cpuAffinity": None,
        "isolation": {"tier": "tier1-cooperative"},
        "cutoff": {"drainSeconds": 5, "lateResultsArchived": True},
        "adapterConfig": {
            "harnessCommand": ["/usr/bin/score", "{repo}", "{output}"],
            "formula": "throughput-v1",
            "editSurface": {"allowedLineRanges": {"src/kernel.py": [[1, 2]]}},
        },
    }


class EvaluatorBindingTest(RunnerEntryTest):
    """D7: the optional evaluator handle, and what a missing or changed one means."""

    def store(self):
        root = self.root / "evaluator-store"
        root.mkdir(mode=0o700)
        return root

    def config_file(self, document=None):
        target = self.root / "evaluator.json"
        payload = document if document is not None else evaluator_config()
        target.write_text(json.dumps(payload) + "\n", encoding="utf-8")
        return target

    def declared(self):
        from peer_swarm import config as evaluator_config_module
        return {"adapter": "mls-bench", "version": 1,
                "configSha256": evaluator_config_module.config_hash(evaluator_config())}

    def test_no_declared_evaluator_means_no_handle(self):
        self.assertIsNone(peer_runner.evaluator_for({"evaluator": None}, environ={}))

    def test_a_declared_evaluator_without_a_root_is_absent_not_a_zero(self):
        plan = {"evaluator": self.declared()}
        self.assertIsNone(peer_runner.evaluator_for(plan, environ={}))
        self.assertIsNone(peer_runner.evaluator_for(
            plan, environ={"PEER_TRIAL_EVALUATOR_ROOT": str(self.store())}))

    def test_a_configured_evaluator_is_bound_to_the_pinned_config_hash(self):
        plan = {"evaluator": self.declared()}
        evaluator = peer_runner.evaluator_for(plan, environ={
            "PEER_TRIAL_EVALUATOR_ROOT": str(self.store()),
            "PEER_TRIAL_EVALUATOR_CONFIG": str(self.config_file()),
        })
        self.assertEqual(evaluator.config["adapter"], {"name": "mls-bench", "version": 1})

    def test_a_config_that_does_not_match_the_pin_is_refused(self):
        from peer_swarm.errors import Refusal
        plan = {"evaluator": dict(self.declared(), configSha256="0" * 64)}
        with self.assertRaises(Refusal) as caught:
            peer_runner.evaluator_for(plan, environ={
                "PEER_TRIAL_EVALUATOR_ROOT": str(self.store()),
                "PEER_TRIAL_EVALUATOR_CONFIG": str(self.config_file()),
            })
        self.assertEqual(caught.exception.code, "peer_plan_invalid")
        self.assertEqual(caught.exception.details["field"], "evaluator.configSha256")


if __name__ == "__main__":
    unittest.main()
