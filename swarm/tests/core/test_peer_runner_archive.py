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
from coordinator_io import digest, read_bytes as coordinator_read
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


def summary_document(**overrides):
    """A complete, valid `trial-summary.json`: the archive derives its report from exactly this."""
    document = {
        "schemaVersion": 1,
        "kind": "peer_trial_summary",
        "trialId": "trial-1",
        "launchId": "launch-1",
        "planSha256": "f" * 64,
        "state": "released",
        "resolved": {"peers": 1, "runs": 1, "worktrees": 1, "workerLimit": 1,
                     "controllerLimit": 1},
        "startedAt": "2026-01-01T00:00:00+00:00",
        "finishedAt": "2026-01-01T00:01:00+00:00",
        "isolationTier": "tier1-cooperative",
        "members": [{"memberId": "peer-1", "runId": "run-1", "dispatchId": "d-1",
                     "dispatchState": "stopped", "usage": {"coverage": "unknown"},
                     "release": {"state": "released"}}],
        "termination": {"reason": "unknown", "slots": {}},
        "gaps": [],
        "usage": {"final": False,
                  "members": {"peer-1": {"tokens": None, "receipt": None,
                                         "coverage": "unknown"}}},
        "archive": {"state": "pending"},
    }
    document.update(overrides)
    return document


class TrialArchiveTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.archive_root = self.root / "archive"
        self.archive_root.mkdir(mode=0o700)
        self.capture_dir = self.root / "capture"
        capture_module.write_bundle(self.capture_dir, {"git/head.txt": "a" * 40 + "\n"})
        self.summary_path = self.capture_dir / "trial-summary.json"
        summary_module.write(self.summary_path, summary_document())
        # The state directory's own location: a retry verifies this and never re-takes it.
        self.state = self.root / "state"
        self.snapshot = self.state / "freeze.v1"

    def freeze(self, *, read=None, snapshot=None):
        return archive_module.open_freeze(self.capture_dir, snapshot or self.snapshot,
                                          read=read)

    def archive(self, *, read=None, snapshot=None):
        frozen = self.freeze(read=read, snapshot=snapshot)
        return archive_module.archive_capture(
            self.archive_root, trial_id="trial-1", title="peer trial trial-1",
            files=frozen["files"])

    def manifest(self, receipt):
        path = Path(receipt["path"]) / "manifest.json"
        return {row["path"]: row["sha256"]
                for row in json.loads(path.read_text(encoding="utf-8"))["files"]}

    def archived(self, receipt, relative):
        return (Path(receipt["path"]) / relative).read_text(encoding="utf-8")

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
        self.assertEqual(rows[-1]["members"], ["peer-1"])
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

    # -- the report is rendered from the frozen summary, never the live one ---------------

    def test_the_report_is_rendered_from_the_frozen_summary_not_the_live_one(self):
        # Review finding: `files` came from the freeze but `report.md` and the index's `members`
        # came from the live `captures/trial-summary.json`. Editing that file after the freeze
        # produced an archive whose report contradicted the summary archived beside it. Both are
        # now rendered from the same frozen bytes.
        frozen = self.freeze()
        summary_module.write(self.summary_path, summary_document(
            termination={"reason": "DIAGNOSTIC_CHANGED_AFTER_FREEZE", "slots": {}}))
        receipt = archive_module.archive_capture(
            self.archive_root, trial_id="trial-1", title="peer trial trial-1",
            files=frozen["files"])
        report = self.archived(receipt, "report.md")
        archived_summary = json.loads(self.archived(receipt, "capture/trial-summary.json"))
        self.assertEqual(archived_summary["termination"]["reason"], "unknown")
        self.assertIn("termination: unknown", report)
        self.assertNotIn("DIAGNOSTIC_CHANGED_AFTER_FREEZE", report)
        rows = [json.loads(line) for line in
                (self.archive_root / "index.jsonl").read_text(encoding="utf-8").splitlines()]
        self.assertEqual(rows[-1]["members"], ["peer-1"])

    def test_a_missing_live_summary_does_not_change_the_archive(self):
        frozen = self.freeze()
        self.summary_path.unlink()
        self.assertEqual(self.freeze()["changed"]["paths"], ["trial-summary.json"])
        receipt = archive_module.archive_capture(
            self.archive_root, trial_id="trial-1", title="peer trial trial-1",
            files=frozen["files"])
        self.assertEqual(receipt["state"], ARCHIVED)
        self.assertIn("termination: unknown", self.archived(receipt, "report.md"))
        self.assertIn("capture/trial-summary.json", self.manifest(receipt))

    def test_a_corrupt_live_summary_does_not_change_the_archive(self):
        frozen = self.freeze()
        self.summary_path.write_bytes(b"{not json")
        self.assertEqual(self.freeze()["changed"]["paths"], ["trial-summary.json"])
        receipt = archive_module.archive_capture(
            self.archive_root, trial_id="trial-1", title="peer trial trial-1",
            files=frozen["files"])
        self.assertEqual(receipt["state"], ARCHIVED)
        self.assertIn("termination: unknown", self.archived(receipt, "report.md"))

    def test_a_corrupt_frozen_summary_is_refused_instead_of_rendered_from_the_live_one(self):
        # The snapshot is what the archive trusts. A snapshot whose own summary no longer parses is
        # a named refusal: falling back to the live file would archive a report the evidence beside
        # it does not support, and re-freezing would replace the first attempt's evidence.
        self.freeze()
        target = self.snapshot / "trial-summary.json"
        target.write_bytes(b"{not json")
        manifest_path = self.snapshot / archive_module.FREEZE_MANIFEST
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        for row in manifest["files"]:
            if row["path"] == "trial-summary.json":
                row["sha256"] = digest(target.read_bytes())
        manifest_path.write_text(json.dumps(manifest, indent=2, sort_keys=True) + "\n",
                                 encoding="utf-8")
        with self.assertRaises(Refusal) as raised:
            self.archive()
        self.assertEqual(raised.exception.code, "peer_summary_invalid")
        self.assertEqual(raised.exception.details.get("field"), "frozen.trial-summary.json")
        self.assertEqual(list(self.archive_root.glob("trial-*")), [])
        # The first evidence is untouched: the retry refused, it did not re-freeze.
        self.assertEqual(target.read_bytes(), b"{not json")

    # -- the freeze boundary -------------------------------------------------------------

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
        self.assertIn("capture/board/export.json", self.manifest(receipt))
        self.assertEqual(self.archived(receipt, "capture/board/export.json"),
                         '{"posts": [], "final": true}\n')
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
        self.assertEqual(self.archived(receipt, "capture/board/export.json"),
                         '{"v": 2, "more": true}\n')
        self.assertEqual(self.freeze()["state"], "reused")

    def test_a_capture_that_keeps_changing_is_refused_instead_of_archived(self):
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
        first = self.archive()
        (self.capture_dir / "git" / "head.txt").write_text("c" * 40 + "\n", encoding="utf-8")
        (self.capture_dir / "late.txt").write_text("late\n", encoding="utf-8")
        frozen = self.freeze()
        self.assertEqual(frozen["state"], "reused")
        self.assertEqual(sorted(frozen["changed"]["paths"]), ["git/head.txt", "late.txt"])
        second = self.archive()
        self.assertTrue(second["retry"])
        self.assertEqual(self.manifest(second), self.manifest(first))
        self.assertEqual(self.archived(second, "capture/git/head.txt"), "a" * 40 + "\n")

    def test_a_retry_never_rewrites_the_first_evidence(self):
        # "Do not re-freeze or overwrite the first attempt to hide a difference": the sealed
        # snapshot is byte-for-byte and mtime-for-mtime the same after a retry that saw a change.
        self.archive()
        before = {path.relative_to(self.snapshot).as_posix(): (path.read_bytes(),
                                                               path.stat().st_mtime_ns)
                  for path in self.snapshot.rglob("*") if path.is_file()}
        summary_module.write(self.summary_path, summary_document(
            termination={"reason": "LATER", "slots": {}}))
        self.archive()
        after = {path.relative_to(self.snapshot).as_posix(): (path.read_bytes(),
                                                              path.stat().st_mtime_ns)
                 for path in self.snapshot.rglob("*") if path.is_file()}
        self.assertEqual(before, after)

    def test_a_snapshot_that_no_longer_verifies_is_refused_by_name(self):
        self.freeze()
        target = self.snapshot / "git" / "head.txt"
        target.write_text("b" * 40 + "\n", encoding="utf-8")
        with self.assertRaises(Refusal) as raised:
            self.freeze()
        self.assertEqual(raised.exception.code, "peer_capture_changed")
        self.assertEqual(raised.exception.details.get("reason"), "frozen_capture_changed")

    def test_a_bundle_manifest_that_declares_a_missing_file_refuses_the_freeze(self):
        (self.capture_dir / "git" / "head.txt").unlink()
        with self.assertRaises(Refusal) as raised:
            self.freeze()
        self.assertEqual(raised.exception.code, "peer_capture_invalid")
        self.assertEqual(raised.exception.details.get("reason"),
                         "capture_manifest_mismatch")
        self.assertFalse(self.snapshot.exists())

    def test_a_write_during_the_copy_cannot_reach_the_archive(self):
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
                files=frozen["files"])
        self.assertTrue(landed)
        self.assertEqual(receipt["state"], ARCHIVED)
        self.assertEqual(self.archived(receipt, "capture/board/export.json"),
                         '{"posts": [], "final": true}\n')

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

    # -- durability of the published snapshot --------------------------------------------

    def test_a_crash_while_sealing_leaves_no_snapshot_to_trust(self):
        # The publish step is "all files, then the manifest, then one rename". A failure anywhere
        # before the rename leaves nothing a retry could mistake for evidence — only the next
        # attempt's own staging directory, which is removed.
        real_write_new = archive_module.write_new
        calls = []

        def failing_write_new(target, value):
            calls.append(str(target))
            if len(calls) == 2:
                raise OSError("disk full")
            return real_write_new(target, value)

        with mock.patch.object(archive_module, "write_new", failing_write_new):
            with self.assertRaises(OSError):
                self.freeze()
        self.assertFalse(archive_module.has_freeze(self.snapshot))
        self.assertFalse(self.snapshot.exists())
        self.assertEqual(list(self.state.glob(".freeze-*")), [])
        # The retry is a first freeze again, and it produces a complete, verifiable snapshot.
        frozen = self.freeze()
        self.assertEqual(frozen["state"], "created")
        self.assertEqual(archive_module.open_freeze(
            self.capture_dir, self.snapshot)["state"], "reused")

    def test_the_snapshot_is_fsynced_through_the_repository_primitive(self):
        # The durability the docstring claims, made checkable: every frozen file (manifest
        # included) is created through `write_new`, which fsyncs the file and its directory, and
        # the rename's parent directory is fsynced so the published name survives a crash.
        real_write_new = archive_module.write_new
        written, synced = [], []

        def recording_write_new(target, value):
            written.append(Path(target))
            return real_write_new(target, value)

        real_fsync_dir = archive_module.fsync_dir

        def recording_fsync_dir(directory):
            synced.append(Path(directory))
            return real_fsync_dir(directory)

        with mock.patch.object(archive_module, "write_new", recording_write_new), \
                mock.patch.object(archive_module, "fsync_dir", recording_fsync_dir):
            frozen = self.freeze()
        names = {path.name for path in written}
        self.assertIn(archive_module.FREEZE_MANIFEST, names)
        self.assertIn("trial-summary.json", names)
        # Everything was written inside one staging directory (nothing appeared beside it), which
        # is what the single rename then publishes.
        def staging_root(path):
            cut = next(index for index, part in enumerate(path.parts)
                       if part.startswith(".freeze-"))
            return Path(*path.parts[:cut + 1])

        self.assertEqual({staging_root(path) for path in written}, {staging_root(written[0])})
        self.assertEqual(staging_root(written[0]).parent, self.state)
        self.assertEqual({path.relative_to(staging_root(path)) for path in written},
                         {Path(archive_module.FREEZE_MANIFEST),
                          Path("trial-summary.json"), Path("git/head.txt"),
                          Path("capture.json")})
        self.assertIn(self.state, synced)
        self.assertTrue(frozen["files"])


class SummaryTest(unittest.TestCase):
    def document(self, **overrides):
        return summary_document(**overrides)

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
