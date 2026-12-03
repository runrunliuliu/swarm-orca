"""The supervised scheduler entry: the frozen argv, and refusals before any effect."""

import json
import os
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
            "runtime": {"cli": "orca", "profile": "trae"},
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

    def test_the_frozen_argv_parses(self):
        args = peer_runner.parse(self.argv())
        self.assertEqual(args.launch_id, "launch-1")
        self.assertEqual(args.poll_seconds, 5.0)

    def test_a_missing_archive_root_is_refused_before_any_effect(self):
        code = peer_runner.main(self.argv())
        self.assertEqual(code, 1)
        self.assertFalse((self.work / ".peer-trial" / "journal.v1.jsonl").exists())

    def test_an_unreadable_plan_is_refused(self):
        code = peer_runner.main(self.argv(plan=str(self.work / "missing.json")))
        self.assertEqual(code, 1)


if __name__ == "__main__":
    unittest.main()
