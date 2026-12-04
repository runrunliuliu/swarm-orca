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
from coordinator_io import read_bytes as coordinator_read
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
        # The state directory's own location: a retry verifies this and never re-takes it.
        self.state = self.root / "state"
        self.snapshot = self.state / "freeze.v1"

    def freeze(self, *, read=None, snapshot=None):
        return archive_module.open_freeze(self.capture_dir, snapshot or self.snapshot,
                                          read=read)

    def archive(self, report="# trial\n", *, read=None, snapshot=None):
        frozen = self.freeze(read=read, snapshot=snapshot)
        return archive_module.archive_capture(
            self.archive_root, trial_id="trial-1", title="peer trial trial-1",
            report=report, files=frozen["files"], members=["peer-1"])

    def manifest(self, receipt):
        path = Path(receipt["path"]) / "manifest.json"
        return {row["path"]: row["sha256"]
                for row in json.loads(path.read_text(encoding="utf-8"))["files"]}

    # -- the trial-key archive contract ------------------------------------------------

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

    def test_a_retry_uses_the_same_snapshot_and_directory(self):
        first = self.archive()
        second = self.archive()
        self.assertTrue(second["retry"])
        self.assertEqual(second["path"], first["path"])
        self.assertEqual(len((self.archive_root / "index.jsonl").read_text(
            encoding="utf-8").splitlines()), 1)

    def test_another_capture_of_the_same_trial_id_does_not_reuse_the_directory(self):
        # A second *capture* (a different freeze, not a retry of this one) must not be verified
        # against bytes it never produced: that is the "same trial, two attempts" case the frozen
        # snapshot now makes decidable instead of a race.
        self.archive()
        # A second capture of the same trial id: different bytes, so it must not be verified against
        # the first snapshot's directory. `write_bundle` refuses to rewrite a bundle manifest, so the
        # extra file is written beside it — an undeclared file is still part of the capture.
        (self.capture_dir / "extra.txt").write_text("more", encoding="utf-8")
        with self.assertRaises(Refusal) as raised:
            self.archive(snapshot=self.root / "state2" / "freeze.v1")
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

    # -- the freeze boundary (issue #172) ----------------------------------------------

    def test_a_file_landing_after_the_enumeration_is_in_the_frozen_archive(self):
        # The reported gap: enumeration happened, `board/export.json` landed afterwards, and the
        # archive silently described a file set that never existed. The second enumeration notices
        # the new file, the freeze is retaken, and the late file is *in* the archive.
        board = self.capture_dir / "board" / "export.json"
        late = []

        def read(target):
            payload = coordinator_read(target)
            if not late:
                board.parent.mkdir(parents=True, exist_ok=True)
                board.write_text('{"posts": [], "final": true}\n', encoding="utf-8")
                late.append(str(target))
            return payload

        receipt = self.archive(read=read)
        self.assertTrue(late)
        recorded = self.manifest(receipt)
        self.assertIn("capture/board/export.json", recorded)
        self.assertEqual(
            (Path(receipt["path"]) / "capture" / "board" / "export.json").read_text(
                encoding="utf-8"), '{"posts": [], "final": true}\n')
        self.assertEqual(lookup(self.archive_root, trial="trial-1")["state"], ARCHIVED)

    def test_a_file_rewritten_while_it_is_read_is_frozen_at_its_settled_bytes(self):
        # A write inside the read window: the first attempt sees the identity move, so it is
        # discarded and the retaken freeze archives the settled bytes — not a torn mix of both.
        board = self.capture_dir / "board" / "export.json"
        board.parent.mkdir(parents=True, exist_ok=True)
        board.write_text('{"v": 1}\n', encoding="utf-8")
        rewrites = []

        def read(target):
            payload = coordinator_read(target)
            if Path(target) == board and not rewrites:
                board.write_text('{"v": 2, "more": true}\n', encoding="utf-8")
                rewrites.append(str(target))
            return payload

        receipt = self.archive(read=read)
        self.assertTrue(rewrites)
        archived = Path(receipt["path"]) / "capture" / "board" / "export.json"
        self.assertEqual(archived.read_text(encoding="utf-8"), '{"v": 2, "more": true}\n')
        self.assertEqual(self.freeze()["state"], "reused")

    def test_a_capture_that_keeps_changing_is_refused_instead_of_archived(self):
        # Not "eventually consistent": a capture that never settles is a named refusal, with no
        # archive directory and no snapshot left behind for a later attempt to trust.
        counter = []

        def read(target):
            payload = coordinator_read(target)
            counter.append(str(target))
            if Path(target).name == "head.txt":
                # One new file per attempt: the set this archive would describe keeps growing.
                (self.capture_dir / ("late-%d.txt" % (len(counter)))).write_text(
                    "late\n", encoding="utf-8")
            return payload

        started_at = time.monotonic()
        with self.assertRaises(Refusal) as raised:
            self.archive(read=read)
        self.assertEqual(raised.exception.code, "peer_capture_changed")
        self.assertEqual(raised.exception.details.get("reason"),
                         "capture_changed_during_freeze")
        self.assertLess(time.monotonic() - started_at, 10)
        self.assertEqual(len(list(self.capture_dir.glob("late-*.txt"))),
                         archive_module.FREEZE_ATTEMPTS)
        self.assertEqual(list(self.archive_root.glob("trial-*")), [])
        self.assertFalse(self.snapshot.exists())

    def test_a_retry_reuses_the_frozen_snapshot_and_reports_a_later_change(self):
        # The other half of #172: the snapshot used to die with the call, so a retry re-read the
        # live capture and could archive a *different* file set under the same name. Now the
        # snapshot is durable and reused, and a later live change is reported beside it.
        first = self.archive()
        (self.capture_dir / "git" / "head.txt").write_text("c" * 40 + "\n", encoding="utf-8")
        (self.capture_dir / "late.txt").write_text("late\n", encoding="utf-8")
        frozen = self.freeze()
        self.assertEqual(frozen["state"], "reused")
        self.assertEqual(sorted(frozen["changed"]["paths"]), ["git/head.txt", "late.txt"])
        second = self.archive()
        self.assertTrue(second["retry"])
        self.assertEqual(self.manifest(second), self.manifest(first))
        self.assertEqual(
            (Path(second["path"]) / "capture" / "git" / "head.txt").read_text(encoding="utf-8"),
            "a" * 40 + "\n")

    def test_a_snapshot_that_no_longer_verifies_is_refused_by_name(self):
        self.freeze()
        target = self.snapshot / "git" / "head.txt"
        target.write_text("b" * 40 + "\n", encoding="utf-8")
        with self.assertRaises(Refusal) as raised:
            self.freeze()
        self.assertEqual(raised.exception.code, "peer_capture_changed")
        self.assertEqual(raised.exception.details.get("reason"), "frozen_capture_changed")

    def test_a_bundle_manifest_that_declares_a_missing_file_refuses_the_freeze(self):
        # Each bundle's own `capture.json` is the capture's statement of what it wrote: a file the
        # capture declared but no longer holds is an incomplete capture, not a smaller archive.
        (self.capture_dir / "git" / "head.txt").unlink()
        with self.assertRaises(Refusal) as raised:
            self.freeze()
        self.assertEqual(raised.exception.code, "peer_capture_invalid")
        self.assertEqual(raised.exception.details.get("reason"),
                         "capture_manifest_mismatch")
        self.assertFalse(self.snapshot.exists())

    def test_a_write_during_the_copy_cannot_reach_the_archive(self):
        # The archive now copies the frozen sources, so a writer landing at copy time changes
        # nothing: the manifest still describes the capture that was frozen.
        board = self.capture_dir / "board" / "export.json"
        board.parent.mkdir(parents=True, exist_ok=True)
        board.write_text('{"posts": [], "final": true}\n', encoding="utf-8")
        frozen = self.freeze()
        landed = []
        real_create = archive_module.create

        def racing_create(*args, **kwargs):
            board.write_text('{"posts": [{"id": "p1"}], "final": true}\n', encoding="utf-8")
            landed.append(True)
            return real_create(*args, **kwargs)

        with mock.patch.object(archive_module, "create", racing_create):
            receipt = archive_module.archive_capture(
                self.archive_root, trial_id="trial-1", title="peer trial trial-1",
                report="# trial\n", files=frozen["files"], members=["peer-1"])
        self.assertTrue(landed)
        self.assertEqual(receipt["state"], ARCHIVED)
        self.assertEqual(
            (Path(receipt["path"]) / "capture" / "board" / "export.json").read_text(
                encoding="utf-8"), '{"posts": [], "final": true}\n')
        self.assertEqual(lookup(self.archive_root, trial="trial-1")["state"], ARCHIVED)

    def test_a_file_that_never_settles_inside_its_own_read_is_refused(self):
        writes = []

        def unstable(target):
            writes.append(str(target))
            return b""

        with self.assertRaises(Refusal) as raised:
            self.freeze(read=unstable)
        self.assertEqual(raised.exception.code, "peer_capture_changed")
        self.assertEqual(raised.exception.details.get("reason"), "capture_not_settled")
        self.assertEqual(len(writes), archive_module.FREEZE_ATTEMPTS)
        self.assertFalse(self.snapshot.exists())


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
