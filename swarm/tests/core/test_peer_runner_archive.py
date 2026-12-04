"""Capture, trial archive and summary: retries reuse evidence, unknown is not zero, no fake issue."""

import json
import os
from pathlib import Path
import subprocess
import tempfile
import time
import unittest
from unittest import mock

from delivery_archive import ARCHIVED, NONE, create, declare_none, lookup
from peer_swarm import archive as archive_module
from peer_swarm import capture as capture_module
from peer_swarm import guardian
from peer_swarm import summary as summary_module
from peer_swarm.errors import Refusal


def git(path, *args):
    env = {"GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@e", "GIT_COMMITTER_NAME": "t",
           "GIT_COMMITTER_EMAIL": "t@e", "PATH": os.environ.get("PATH", "")}
    return subprocess.run(["git"] + list(args), cwd=path, check=True, env=env,
                          stdout=subprocess.PIPE).stdout.decode()


class GitEvidenceTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.repo = self.root / "repo"
        self.repo.mkdir()
        git(self.repo, "init", "-q")
        (self.repo / "tracked.txt").write_text("one\n", encoding="utf-8")
        git(self.repo, "add", "tracked.txt")
        git(self.repo, "commit", "-q", "-m", "base")
        (self.repo / "tracked.txt").write_text("one\ntwo\n", encoding="utf-8")
        (self.repo / "new.txt").write_text("untracked\n", encoding="utf-8")

    def test_final_head_diff_and_untracked_are_captured(self):
        evidence = capture_module.git_evidence(self.repo)
        self.assertEqual(len(evidence["head"]), 40)
        self.assertIn("+two", evidence["diff"])
        self.assertEqual([row["path"] for row in evidence["untracked"]], ["new.txt"])

    def test_a_sibling_directory_that_shares_the_prefix_is_outside(self):
        # A string-prefix check treats `/root/repo-evil` as inside `/root/repo`; the path must be
        # compared component-wise instead.
        sibling = self.root / "repo-evil"
        sibling.mkdir()
        (sibling / "secret.txt").write_text("secret\n", encoding="utf-8")
        (self.repo / "link.txt").symlink_to(sibling / "secret.txt")
        evidence = capture_module.git_evidence(self.repo)
        rows = {row["path"]: row for row in evidence["untracked"]}
        self.assertEqual(rows["link.txt"]["gap"], "outside_worktree")
        self.assertIsNone(rows["link.txt"]["sha256"])

    def test_a_bounded_step_that_does_not_answer_is_a_gap_not_a_hang(self):
        def slow():
            time.sleep(5)

        started = time.monotonic()
        value, gap = capture_module.call_bounded(slow, 0.05)
        self.assertLess(time.monotonic() - started, 2)
        self.assertIsNone(value)
        self.assertEqual(gap["code"], "capture_step_timeout")

    def test_a_bundle_retry_reuses_identical_bytes_and_refuses_a_change(self):
        target = self.root / "capture"
        capture_module.write_bundle(target, {"a.txt": "one"})
        capture_module.write_bundle(target, {"a.txt": "one"})
        with self.assertRaises(Refusal) as raised:
            capture_module.write_bundle(target, {"a.txt": "two"})
        self.assertEqual(raised.exception.code, "peer_capture_changed")


class TrialArchiveTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.archive_root = self.root / "archive"
        self.archive_root.mkdir(mode=0o700)
        self.capture_dir = self.root / "capture"
        capture_module.write_bundle(self.capture_dir, {"git/head.txt": "a" * 40 + "\n"})

    def archive(self, report="# trial\n"):
        return archive_module.archive_capture(
            self.archive_root, trial_id="trial-1", title="peer trial trial-1",
            report=report, capture_dir=self.capture_dir, members=["peer-1"])

    def test_a_trial_archive_uses_the_trial_key_and_never_an_issue_number(self):
        receipt = self.archive()
        self.assertFalse(receipt["retry"])
        self.assertEqual(receipt["state"], ARCHIVED)
        self.assertTrue(Path(receipt["path"]).is_dir())
        rows = [json.loads(line) for line in
                (self.archive_root / "index.jsonl").read_text(encoding="utf-8").splitlines()]
        self.assertEqual(rows[-1]["trial"], "trial-1")
        self.assertIsNone(rows[-1]["issue"])
        self.assertEqual(lookup(self.archive_root, trial="trial-1")["state"], ARCHIVED)

    def test_a_retry_uses_the_same_capture_and_directory(self):
        first = self.archive()
        second = self.archive()
        self.assertTrue(second["retry"])
        self.assertEqual(second["path"], first["path"])
        self.assertEqual(len((self.archive_root / "index.jsonl").read_text(
            encoding="utf-8").splitlines()), 1)

    def test_a_different_capture_does_not_open_a_second_directory(self):
        self.archive()
        (self.capture_dir / "extra.txt").write_text("more", encoding="utf-8")
        with self.assertRaises(Refusal) as raised:
            self.archive()
        self.assertEqual(raised.exception.code, "archive_manifest_mismatch")
        self.assertEqual(len(list(self.archive_root.glob("trial-*"))), 1)

    def test_declared_none_is_distinct_from_an_archive(self):
        declared = declare_none(self.archive_root, trial="trial-2", reason="no evidence")
        self.assertEqual(declared["state"], NONE)
        self.assertTrue(declared["comment"].startswith("archived: none ("))
        self.assertEqual(lookup(self.archive_root, trial="trial-2")["state"], NONE)
        self.assertEqual(lookup(self.archive_root, trial="trial-3")["state"], "unknown")

    def test_the_issue_form_still_works(self):
        receipt = create(self.archive_root, issue=139, title="peer runner",
                         worktree="repo::/workspace/w", report="# delivery\n")
        self.assertEqual(lookup(self.archive_root, issue=139)["state"], ARCHIVED)
        self.assertEqual(Path(receipt["path"]).name, "issue-139-peer-runner")

    def test_readback_detects_a_changed_archived_file(self):
        receipt = self.archive()
        target = Path(receipt["path"]) / "capture" / "git" / "head.txt"
        target.write_text("b" * 40 + "\n", encoding="utf-8")
        with self.assertRaises(Refusal) as raised:
            self.archive()
        self.assertEqual(raised.exception.code, "archive_manifest_mismatch")

    def test_a_capture_written_during_the_copy_does_not_become_a_manifest_mismatch(self):
        # #172: the file set and its digests were read from the live capture, and `create` read the
        # sources again. A writer landing in that window (a Board export finishing) made the
        # finished archive describe a different file set, and the trial failed as
        # `archive_manifest_mismatch` with evidence that was in fact fine. The archive is built
        # from a frozen snapshot, so a write after the freeze is simply not part of it.
        board = self.capture_dir / "board" / "export.json"
        board.parent.mkdir()
        board.write_text('{"posts": [], "final": true}\n', encoding="utf-8")
        landed = []
        real_create = archive_module.create

        def racing_create(*args, **kwargs):
            # The window the old code left open: amend the capture after it was enumerated and
            # hashed, just before the ordered copy starts.
            board.write_text('{"posts": [{"id": "p1"}], "final": true}\n', encoding="utf-8")
            landed.append(True)
            return real_create(*args, **kwargs)

        with mock.patch.object(archive_module, "create", racing_create):
            receipt = archive_module.archive_capture(
                self.archive_root, trial_id="trial-1", title="peer trial trial-1",
                report="# trial\n", capture_dir=self.capture_dir, members=["peer-1"])
        self.assertTrue(landed)
        self.assertEqual(receipt["state"], ARCHIVED)
        archived = Path(receipt["path"]) / "capture" / "board" / "export.json"
        self.assertEqual(archived.read_text(encoding="utf-8"),
                         '{"posts": [], "final": true}\n')
        self.assertEqual(lookup(self.archive_root, trial="trial-1")["state"], ARCHIVED)

    def test_a_capture_that_never_settles_is_refused_before_a_directory_exists(self):
        # A capture file still being written is not archived as if it were final, and the refusal
        # is its own code (`peer_capture_changed`), not a copy that disagrees with its manifest.
        with tempfile.TemporaryDirectory() as temp:
            staging = Path(temp).resolve()
            writes = []

            def unstable(target):
                writes.append(str(target))
                return b""

            started_at = time.monotonic()
            with self.assertRaises(Refusal) as raised:
                archive_module.freeze_capture(self.capture_dir, staging, read=unstable)
            self.assertEqual(raised.exception.code, "peer_capture_changed")
            self.assertEqual(raised.exception.details.get("reason"), "capture_not_settled")
            self.assertLess(time.monotonic() - started_at, 5)
            self.assertEqual(len(writes), archive_module.FREEZE_ATTEMPTS)
        self.assertEqual(list(self.archive_root.glob("trial-*")), [])


class SummaryTest(unittest.TestCase):
    def document(self, **overrides):
        document = {
            "schemaVersion": 1,
            "resolved": {"peers": 1},
            "members": [{"memberId": "peer-1"}],
            "usage": {"final": False,
                      "members": {"peer-1": {"tokens": None, "receipt": None,
                                             "coverage": "unknown"}}},
            "archive": {"state": "pending"},
            "isolationTier": "tier1-cooperative",
            "termination": {"reason": "unknown", "slots": {}},
        }
        document.update(overrides)
        return document

    def test_unknown_usage_is_null_and_accepted(self):
        summary_module.validate(self.document())

    def test_a_number_without_a_receipt_is_refused(self):
        document = self.document(usage={"final": False, "members": {
            "peer-1": {"tokens": 12, "receipt": None, "coverage": "unknown"}}})
        with self.assertRaises(Refusal) as raised:
            summary_module.validate(document)
        self.assertEqual(raised.exception.details.get("reason"), "no_receipt_but_a_number")

    def test_an_absent_token_field_is_refused(self):
        document = self.document(usage={"final": False, "members": {
            "peer-1": {"receipt": None, "coverage": "unknown"}}})
        with self.assertRaises(Refusal) as raised:
            summary_module.validate(document)
        self.assertEqual(raised.exception.details.get("reason"),
                         "unknown_must_be_null_not_absent")

    def test_a_final_usage_claim_is_refused(self):
        document = self.document(usage={"final": True, "members": {
            "peer-1": {"tokens": None, "receipt": None, "coverage": "unknown"}}})
        with self.assertRaises(Refusal) as raised:
            summary_module.validate(document)
        self.assertEqual(raised.exception.details.get("reason"),
                         "a pre-release snapshot is never final")

    def test_one_row_per_planned_member(self):
        document = self.document(members=[])
        with self.assertRaises(Refusal) as raised:
            summary_module.validate(document)
        self.assertEqual(raised.exception.details.get("reason"),
                         "one_row_per_planned_member")

    def test_a_summary_without_a_termination_reason_is_refused(self):
        document = self.document()
        del document["termination"]
        with self.assertRaises(Refusal) as raised:
            summary_module.validate(document)
        self.assertEqual(raised.exception.details.get("reason"),
                         "termination_reason_required")


class GuardianTest(unittest.TestCase):
    def test_the_timer_only_appends_a_cutoff_intent(self):
        with tempfile.TemporaryDirectory() as temp:
            target = Path(temp).resolve() / "intents.jsonl"
            record = guardian.notify(target, reason="trial_deadline")
            self.assertEqual(record["intent"], "cutoff")
            self.assertEqual(record["source"], "guardian_timer")
            lines = target.read_text(encoding="utf-8").splitlines()
            self.assertEqual(len(lines), 1)

    def test_an_unavailable_user_systemd_is_refused_by_name(self):
        with self.assertRaises(Refusal) as raised:
            guardian.require_supported({"PATH": "/nonexistent"})
        self.assertEqual(raised.exception.code, "peer_guardian_unsupported")
        self.assertIn("systemdRun", raised.exception.details.get("missing"))

    def test_the_timer_argv_never_names_an_owner_action(self):
        from datetime import datetime, timedelta, timezone
        argv = guardian.timer_argv(trial_id="trial-1", intent_path="/w/intents.jsonl",
                                   deadline=datetime.now(timezone.utc) + timedelta(minutes=5))
        self.assertIn("systemd-run", argv[0])
        self.assertTrue(any(part.startswith("--on-active=") for part in argv))
        self.assertFalse({"worker-stop", "worker-release", "board-close"} & set(argv))


if __name__ == "__main__":
    unittest.main()
