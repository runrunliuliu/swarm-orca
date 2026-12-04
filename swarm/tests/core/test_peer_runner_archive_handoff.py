"""The bridge → Runner archive handoff (#168): one approved root, proven, never env-swapped.

The manifest and `--archive-root` are a single statement: *this launch, this plan, this working
directory, this archive root*. The tests below pin the four legal inputs and every disagreement
that must be refused, because the failure this exists to prevent is silent: evidence written into a
directory nobody approved, then indexed as if it had been.
"""

import json
import os
from pathlib import Path
import tempfile
import unittest

import peer_runner
from peer_swarm import plan as plan_module
from peer_swarm.errors import Refusal


def plan_document(work):
    prompt = "Optimise the kernel."
    return {
        "schemaVersion": 1,
        "trialId": "trial-handoff",
        "task": {"prompt": prompt,
                 "promptSha256": __import__("hashlib").sha256(prompt.encode()).hexdigest()},
        "runtime": {"cli": "orca", "agent": "trae", "model": "gpt-5.6-sol"},
        "baseline": {"repo": str(work), "baseSha": "a" * 40, "scaffoldSha": "b" * 40},
        "members": [{"memberId": "peer-1", "group": "g0", "order": 0,
                     "grantRef": {"path": str(work / "grant.json"), "sha256": "c" * 64}}],
        "limits": {"maxWorkers": 1, "controllerLimit": 1, "launchSkewMs": 0,
                   "startupTimeoutMs": 1000, "perWorkerDurationMs": 1000,
                   "trialDeadlineAt": "2999-01-01T00:00:00+00:00",
                   "stopGraceMs": 0, "evaluatorDrainMs": 0},
        "budget": {"maxSubmissions": 1},
        "board": {"enabled": True},
        "evaluator": None,
        "selection": {"direction": "maximize",
                      "tieBreak": ["earliestAccepted", "candidateSha256"]},
    }


class ArchiveHandoffTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.work = self.root / "work"
        self.work.mkdir(mode=0o700)
        self.state = self.work / ".peer-trial"
        self.state.mkdir(mode=0o700)
        self.approved = self.root / "approved-archive"
        self.approved.mkdir(mode=0o700)
        self.other = self.root / "other-archive"
        self.other.mkdir(mode=0o700)
        self.document = plan_document(self.work)
        self.plan = plan_module.validate(self.document, require_future_deadline=False)

    def manifest(self, **overrides):
        payload = {
            "schemaVersion": 2,
            "launchId": "launch-1",
            "planSha256": plan_module.plan_hash(self.plan),
            "workingDir": str(self.work),
            "archiveRoot": str(self.approved),
            "createdAt": "2026-01-01T00:00:00.000Z",
        }
        payload.update(overrides)
        target = self.state / peer_runner.LAUNCH_MANIFEST_FILE
        target.write_text(json.dumps(payload) + "\n", encoding="utf-8")
        return target

    def resolve(self, **kwargs):
        values = {"state_dir": str(self.state), "launch_id": "launch-1",
                  "plan": self.plan, "environ": {}}
        values.update(kwargs)
        return peer_runner.archive_root(**values)

    def refusal(self, code, **kwargs):
        with self.assertRaises(Refusal) as caught:
            self.resolve(**kwargs)
        self.assertEqual(caught.exception.code, code)
        return caught.exception

    # -- the versioned handoff -------------------------------------------------------------

    def test_the_manifest_and_the_flag_must_agree_and_yield_the_approved_root(self):
        self.manifest()
        root, handoff = self.resolve(argument=str(self.approved))
        self.assertEqual(Path(root), self.approved)
        self.assertEqual(handoff["source"], peer_runner.LAUNCH_MANIFEST_FILE)
        self.assertEqual(handoff["archiveRoot"], str(self.approved))
        self.assertEqual(handoff["planSha256"], plan_module.plan_hash(self.plan))

    def test_a_flag_without_a_manifest_is_a_partial_handoff(self):
        # The dangerous reading would be "the flag is enough"; then an environment variable could
        # still be the only value that was actually checked.
        self.refusal("peer_archive_manifest_missing", argument=str(self.approved))

    def test_an_environment_value_that_disagrees_with_the_manifest_is_refused(self):
        self.manifest()
        error = self.refusal(
            "peer_archive_mismatch",
            argument=str(self.approved),
            environ={"PEER_TRIAL_ARCHIVE_DIR": str(self.other)},
        )
        self.assertIn(peer_runner.LAUNCH_MANIFEST_FILE, error.details["sources"])
        self.assertIn("PEER_TRIAL_ARCHIVE_DIR", error.details["sources"])

    def test_a_manifest_for_another_launch_is_refused(self):
        self.manifest(launchId="launch-2")
        error = self.refusal("peer_archive_manifest_invalid", argument=str(self.approved))
        self.assertEqual(error.details["reason"], "launch_id_mismatch")

    def test_a_manifest_for_another_working_directory_is_refused(self):
        self.manifest(workingDir=str(self.root / "elsewhere"))
        error = self.refusal("peer_archive_manifest_invalid", argument=str(self.approved))
        self.assertEqual(error.details["reason"], "working_dir_mismatch")

    def test_a_manifest_pinned_to_another_plan_is_refused(self):
        self.manifest(planSha256="d" * 64)
        error = self.refusal("peer_archive_manifest_invalid", argument=str(self.approved))
        self.assertEqual(error.details["reason"], "plan_hash_mismatch")

    def test_a_manifest_without_an_archive_root_is_refused(self):
        self.manifest(archiveRoot=None)
        error = self.refusal("peer_archive_manifest_invalid", argument=str(self.approved))
        self.assertEqual(error.details["reason"], "archive_root_missing")

    def test_a_manifest_that_is_not_json_is_refused(self):
        (self.state / peer_runner.LAUNCH_MANIFEST_FILE).write_text("{", encoding="utf-8")
        error = self.refusal("peer_archive_manifest_invalid", argument=str(self.approved))
        self.assertEqual(error.details["reason"], "not_json")

    def test_an_unknown_manifest_version_is_refused(self):
        self.manifest(schemaVersion=1)
        error = self.refusal("peer_archive_manifest_invalid", argument=str(self.approved))
        self.assertEqual(error.details["reason"], "unsupported_manifest_version")

    def test_a_missing_approved_directory_is_refused(self):
        self.manifest()
        error = self.refusal("peer_archive_unconfigured", argument=str(self.root / "gone"))
        self.assertEqual(Path(error.details["path"]), self.root / "gone")

    # -- legacy starts ---------------------------------------------------------------------

    def test_a_legacy_archive_dir_still_starts_without_a_handoff_record(self):
        root, handoff = self.resolve(argument=None, legacy_argument=str(self.approved))
        self.assertEqual(Path(root), self.approved)
        self.assertIsNone(handoff)

    def test_a_legacy_environment_root_still_starts_without_a_handoff_record(self):
        root, handoff = self.resolve(argument=None,
                                     environ={"PEER_TRIAL_ARCHIVE_DIR": str(self.approved)})
        self.assertEqual(Path(root), self.approved)
        self.assertIsNone(handoff)

    def test_nothing_configured_is_a_named_gap_not_a_temporary_directory(self):
        self.refusal("peer_archive_unconfigured", argument=None)

    def test_the_legacy_flag_and_environment_must_also_agree(self):
        self.refusal(
            "peer_archive_mismatch",
            argument=None,
            legacy_argument=str(self.approved),
            environ={"PEER_TRIAL_ARCHIVE_DIR": str(self.other)},
        )


class SchedulerHandoffRecordTest(unittest.TestCase):
    """The verified handoff is journal material, so the receipt does not rest on argv memory."""

    def test_the_scheduler_records_the_handoff_details_it_was_given(self):
        sys_path = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
        self.assertTrue(sys_path.endswith("swarm"))
        from peer_swarm.scheduler import Scheduler  # noqa: F401  (imports the module under test)
        handoff = {"schemaVersion": 2, "source": peer_runner.LAUNCH_MANIFEST_FILE}
        # The constructor takes the handoff and keeps it verbatim; `_plan_details` is what the
        # journal and the summary project from it.
        scheduler = peer_runner.Scheduler.__new__(peer_runner.Scheduler)
        peer_runner.Scheduler.__init__(
            scheduler,
            plan_path="/tmp/plan.json", state_dir="/tmp/state", launch_id="launch-1",
            control_plane_url="http://127.0.0.1:9", bearer_file="/tmp/bearer",
            archive_dir="/tmp/archive", archive_handoff=handoff, native=None,
            supervisor=None,
        )
        scheduler.plan = {"trialId": "trial-handoff"}
        scheduler.plan_sha256 = "0" * 64
        scheduler.resolved = {}
        scheduler.groups = []
        scheduler.working_dir = Path("/tmp/work")
        scheduler.archive_dir = Path("/tmp/archive")
        details = scheduler._plan_details()
        self.assertEqual(details["archiveHandoff"], handoff)
        self.assertEqual(details["archiveDir"], "/tmp/archive")


if __name__ == "__main__":
    unittest.main()
