"""Offline tests for the delivery closeout entry point (issue #233, SWM §5.2 pilot).

The segment under test is worktree-delivery's "verification record -> evidence
archive -> SHA256 read-back" tail. What is pinned here is the failure honesty:
a missing or tampered log, a HEAD that moved past the verified one, a failed
run, a repeated execution and an unverified archive index must all refuse
rather than report success. The archive itself is `delivery_archive.create`;
these tests cover the orchestration and its guards, not the archive format
(that is `test_delivery_archive`).
"""

import io
import json
import shutil
import subprocess
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path

import auto_evolve_evidence as evidence
import delivery_archive
import delivery_closeout as closeout

REPO_ID = "00000000-0000-4000-8000-000000000000"


class Fixture(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.base = Path(self.tmp.name).resolve()
        self.repo = self.base / "repo"
        self.repo.mkdir()
        self.worktree = f"{REPO_ID}::{self.repo}"
        self._git("init", "-q")
        self._git("-c", "user.email=t@t", "-c", "user.name=t",
                  "commit", "-q", "--allow-empty", "-m", "base")
        self.head = self._git("rev-parse", "HEAD").strip()
        self.root = self.base / "archive-root"
        self.root.mkdir(mode=0o700)
        self.log = self.base / "tests.log"
        self.log.write_text("selection: 1/1 modules\n")
        self.report = self.base / "report.md"
        self.report.write_text("# delivery report\n\nverified\n")
        self.verification = self.base / "verification.json"

    def _git(self, *args):
        return subprocess.run(["git", "-C", str(self.repo), *args],
                              capture_output=True, text=True, check=True).stdout

    def record_args(self, **overrides):
        args = ["record", "--repo", str(self.repo), "--command", "tests/run_offline.sh",
                "--cwd", str(self.repo), "--started-at", "1000", "--finished-at", "2000",
                "--exit-code", "0", "--log", str(self.log), "--scope", "targeted",
                "--out", str(self.verification)]
        for key, value in overrides.items():
            flag = "--" + key.replace("_", "-")
            index = args.index(flag)
            args[index + 1] = str(value)
        return args

    def closeout_args(self, **overrides):
        args = ["closeout", "--root", str(self.root), "--issue", "233",
                "--title", "feat(swm): pilot closeout", "--worktree", self.worktree,
                "--repo", str(self.repo), "--report", str(self.report),
                "--verification", str(self.verification)]
        for key, value in overrides.items():
            flag = "--" + key.replace("_", "-")
            index = args.index(flag)
            args[index + 1] = str(value)
        return args

    def run_cli(self, argv):
        out = io.StringIO()
        with redirect_stdout(out):
            code = closeout.main(argv)
        return code, json.loads(out.getvalue())

    def record(self, **overrides):
        code, result = self.run_cli(self.record_args(**overrides))
        self.assertEqual(code, 0, result)
        return result

    def write_verification(self, records):
        self.verification.write_text(json.dumps(records))

    def seed_archive(self, name, log_path, log_sha256):
        """Register a self-consistent archive for this issue/worktree whose record evidence
        is deliberately wrong, the way a mid-flight source change would leave it."""
        sealed_src = self.base / f"{name}-sealed.log"
        sealed_src.write_text("sealed but mismatched\n")
        record = {"command": "tests/run_offline.sh", "cwd": str(self.repo),
                  "startedAt": 1000, "finishedAt": 2000, "exitCode": 0,
                  "passed": True, "headSha": self.head,
                  "log": {"path": log_path, "sha256": log_sha256},
                  "scope": "targeted"}
        staged = self.base / f"{name}-verification.json"
        staged.write_text(json.dumps([record]))
        delivery_archive.create(
            str(self.root), issue=233, title="feat(swm): pilot closeout", name=name,
            worktree=self.worktree, report="# seeded\n",
            files=[{"source": str(staged), "target": "verification.json"},
                   {"source": str(sealed_src), "target": "logs/tests.log"}])


class RecordTests(Fixture):
    def test_record_writes_a_validated_record_with_the_log_digest(self):
        result = self.record()
        self.assertEqual(result["status"], "recorded")
        record = result["data"]["record"]
        self.assertEqual(record["headSha"], self.head)
        self.assertEqual(record["passed"], True)
        self.assertEqual(record["log"]["sha256"], closeout.digest(self.log.read_bytes()))
        stored = json.loads(self.verification.read_text())
        self.assertEqual(stored, [record])

    def test_record_appends_and_accepts_iso_timestamps(self):
        self.record()
        code, result = self.run_cli(self.record_args(
            started_at="2026-01-01T00:00:00Z", finished_at="2026-01-01T00:00:01Z"))
        self.assertEqual(code, 0, result)
        self.assertEqual(result["data"]["records"], 2)
        self.assertEqual(json.loads(self.verification.read_text())[1]["finishedAt"],
                         1767225601000)

    def test_record_dry_run_writes_nothing(self):
        code, result = self.run_cli(self.record_args() + ["--dry-run"])
        self.assertEqual(code, 0, result)
        self.assertEqual(result["status"], "planned")
        self.assertFalse(self.verification.exists())

    def test_record_missing_log_blocks(self):
        code, result = self.run_cli(self.record_args(log=self.base / "absent.log"))
        self.assertEqual(code, 1)
        self.assertEqual(result["status"], "blocked")
        self.assertEqual(result["errors"][0]["code"], "verification_log_missing")

    def test_record_contract_error_is_exit_2_not_a_business_block(self):
        code, result = self.run_cli(self.record_args(cwd="."))
        self.assertEqual(code, 2)
        self.assertEqual(result["status"], "error")
        self.assertEqual(result["errors"][0]["code"], "verification_cwd_absolute_required")
        self.assertFalse(self.verification.exists())

    def test_record_failed_run_is_still_a_valid_record(self):
        result = self.record(exit_code="1")
        self.assertEqual(result["data"]["record"]["passed"], False)
        self.assertEqual(result["data"]["record"]["exitCode"], 1)


class CheckTests(Fixture):
    """The read-only reuse judgement (issue #510): same HEAD, clean tree, all
    passed, intact log digests — anything less fails closed with reason codes."""

    def setUp(self):
        super().setUp()
        self.record()

    def check_args(self, **overrides):
        args = ["check", "--repo", str(self.repo),
                "--verification", str(self.verification)]
        for key, value in overrides.items():
            flag = "--" + key.replace("_", "-")
            index = args.index(flag)
            args[index + 1] = str(value)
        return args

    def check(self, **overrides):
        code, result = self.run_cli(self.check_args(**overrides))
        self.assertEqual(code, 0, result)
        self.assertEqual(result["status"], "checked")
        return result

    def reason_codes(self, result):
        return [reason["code"] for reason in result["data"]["reasons"]]

    def test_check_same_head_clean_tree_is_reusable(self):
        result = self.check()
        self.assertTrue(result["data"]["reusable"])
        self.assertEqual(result["data"]["reasons"], [])
        self.assertEqual(result["data"]["head"], self.head)
        self.assertEqual(result["data"]["records"], 1)
        self.assertEqual(result["data"]["commands"], [
            {"command": "tests/run_offline.sh", "cwd": str(self.repo),
             "scope": "targeted"}])

    def test_check_dedupes_covered_commands(self):
        self.record(command="tests/run_blast.sh", scope="full")
        result = self.check()
        self.assertTrue(result["data"]["reusable"])
        self.assertEqual(len(result["data"]["commands"]), 2)

    def test_check_head_drift_is_not_reusable(self):
        self._git("-c", "user.email=t@t", "-c", "user.name=t",
                  "commit", "-q", "--allow-empty", "-m", "next")
        result = self.check()
        self.assertFalse(result["data"]["reusable"])
        self.assertIn("verification_stale", self.reason_codes(result))

    def test_check_record_for_another_head_is_not_reusable(self):
        records = json.loads(self.verification.read_text())
        foreign = dict(records[0])
        foreign["headSha"] = "0" * 40
        records.append(foreign)
        self.write_verification(records)
        result = self.check()
        self.assertFalse(result["data"]["reusable"])
        self.assertIn("verification_stale", self.reason_codes(result))

    def test_check_dirty_worktree_is_not_reusable(self):
        (self.repo / "untracked.txt").write_text("dirty\n")
        result = self.check()
        self.assertFalse(result["data"]["reusable"])
        self.assertIn("worktree_dirty", self.reason_codes(result))

    def test_check_failed_record_is_not_reusable(self):
        self.record(exit_code="1", started_at="3000", finished_at="4000")
        result = self.check()
        self.assertFalse(result["data"]["reusable"])
        self.assertIn("verification_failed", self.reason_codes(result))

    def test_check_same_command_rerun_pass_supersedes_failure(self):
        self.record(exit_code="1", started_at="3000", finished_at="4000")
        self.record(started_at="5000", finished_at="6000")
        result = self.check()
        self.assertTrue(result["data"]["reusable"])
        self.assertEqual(result["data"]["reasons"], [])
        self.assertEqual(len(result["data"]["superseded"]), 1)
        superseded = result["data"]["superseded"][0]
        self.assertEqual(superseded["headSha"], self.head)
        self.assertEqual(superseded["command"], "tests/run_offline.sh")
        self.assertEqual(superseded["cwd"], str(self.repo))
        self.assertEqual(superseded["finishedAt"], 4000)
        self.assertEqual(superseded["exitCode"], 1)
        self.assertEqual(superseded["supersededBy"],
                         {"finishedAt": 6000, "exitCode": 0})

    def test_check_different_command_failure_is_not_superseded(self):
        self.record(command="tests/run_blast.sh", exit_code="1",
                    started_at="3000", finished_at="4000")
        self.record(started_at="5000", finished_at="6000")
        result = self.check()
        self.assertFalse(result["data"]["reusable"])
        self.assertIn("verification_failed", self.reason_codes(result))
        failed = [reason for reason in result["data"]["reasons"]
                  if reason["code"] == "verification_failed"]
        self.assertEqual(failed[0]["detail"]["command"], "tests/run_blast.sh")

    def test_check_different_cwd_failure_is_not_superseded(self):
        self.record(cwd=self.base, exit_code="1",
                    started_at="3000", finished_at="4000")
        self.record(started_at="5000", finished_at="6000")
        result = self.check()
        self.assertFalse(result["data"]["reusable"])
        self.assertIn("verification_failed", self.reason_codes(result))

    def test_check_failed_record_for_another_head_is_not_reusable(self):
        records = json.loads(self.verification.read_text())
        foreign = dict(records[0])
        foreign.update({"headSha": "0" * 40, "startedAt": 3000,
                        "finishedAt": 4000, "exitCode": 1, "passed": False})
        records.append(foreign)
        self.write_verification(records)
        result = self.check()
        self.assertFalse(result["data"]["reusable"])
        self.assertIn("verification_stale", self.reason_codes(result))
        self.assertEqual(result["data"]["superseded"], [])

    def test_check_tampered_log_is_not_reusable(self):
        self.log.write_text("tampered\n")
        result = self.check()
        self.assertFalse(result["data"]["reusable"])
        self.assertIn("verification_log_changed", self.reason_codes(result))

    def test_check_missing_log_is_not_reusable(self):
        self.log.unlink()
        result = self.check()
        self.assertFalse(result["data"]["reusable"])
        self.assertIn("verification_log_missing", self.reason_codes(result))

    def test_check_latest_record_without_log_field_is_not_reusable(self):
        records = json.loads(self.verification.read_text())
        del records[0]["log"]
        self.write_verification(records)
        result = self.check()
        self.assertFalse(result["data"]["reusable"])
        self.assertIn("verification_log_missing", self.reason_codes(result))

    def test_check_unreadable_verification_is_not_reusable(self):
        self.verification.write_text("{not json")
        result = self.check()
        self.assertFalse(result["data"]["reusable"])
        self.assertIn("verification_file_unreadable", self.reason_codes(result))

    def test_check_schema_invalid_record_is_not_reusable(self):
        records = json.loads(self.verification.read_text())
        records[0]["passed"] = False  # contradicts exitCode 0
        self.write_verification(records)
        result = self.check()
        self.assertFalse(result["data"]["reusable"])
        self.assertIn("verification_passed_contradicts_exit_code",
                      self.reason_codes(result))

    def test_check_empty_verification_is_not_reusable(self):
        self.verification.write_text("[]")
        result = self.check()
        self.assertFalse(result["data"]["reusable"])
        self.assertIn("verification_missing", self.reason_codes(result))

    def test_check_reports_every_reason_not_just_the_first(self):
        self._git("-c", "user.email=t@t", "-c", "user.name=t",
                  "commit", "-q", "--allow-empty", "-m", "next")
        (self.repo / "untracked.txt").write_text("dirty\n")
        self.record(exit_code="1", started_at="3000", finished_at="4000")
        result = self.check()
        codes = self.reason_codes(result)
        self.assertFalse(result["data"]["reusable"])
        self.assertIn("verification_stale", codes)
        self.assertIn("worktree_dirty", codes)
        self.assertIn("verification_failed", codes)

    def test_check_writes_nothing(self):
        before = self.verification.read_bytes()
        self.check()
        self.assertEqual(self.verification.read_bytes(), before)
        self.assertFalse((self.root / "index.jsonl").exists())


class CloseoutTests(Fixture):
    def setUp(self):
        super().setUp()
        self.record()

    def test_closeout_archives_and_reads_back(self):
        code, result = self.run_cli(self.closeout_args())
        self.assertEqual(code, 0, result)
        self.assertEqual(result["status"], "archived")
        archive = result["data"]["archive"]
        directory = Path(archive["path"])
        self.assertEqual(directory.parent, self.root)
        self.assertEqual((directory / "report.md").read_text(), self.report.read_text())
        stored = json.loads((directory / "verification.json").read_text())
        self.assertEqual(stored[0]["headSha"], self.head)
        self.assertTrue(str(Path(stored[0]["log"]["path"])).startswith(str(directory)))
        self.assertTrue((directory / "logs/tests.log").is_file())
        self.assertEqual(result["data"]["readback"]["lookup_state"], "archived")
        self.assertTrue(result["data"]["readback"]["manifest_sha256_verified"])
        self.assertEqual(result["data"]["readback"]["records_revalidated"], 1)
        index = (self.root / "index.jsonl").read_text().splitlines()
        self.assertEqual(len(index), 1)
        self.assertTrue(archive["comment"].startswith("archived: "))
        self.assertIn(str(directory), archive["comment"])

    def test_closeout_archived_records_verify_after_source_logs_removed(self):
        code, result = self.run_cli(self.closeout_args())
        self.assertEqual(code, 0, result)
        directory = Path(result["data"]["archive"]["path"])
        self.log.unlink()
        self.verification.unlink()
        stored = json.loads((directory / "verification.json").read_text())
        self.assertEqual(len(stored), 1)
        for record in stored:
            log_path = Path(record["log"]["path"])
            self.assertTrue(log_path.is_absolute())
            self.assertEqual(log_path.parent, directory / "logs")
            evidence.validate_verification(record)

    def test_closeout_other_worktree_is_a_new_archive(self):
        first = self.run_cli(self.closeout_args())[1]
        other_repo = self.base / "other"
        other_repo.mkdir()
        subprocess.run(["git", "-C", str(other_repo), "init", "-q"], check=True)
        subprocess.run(["git", "-C", str(other_repo), "-c", "user.email=t@t",
                        "-c", "user.name=t", "commit", "-q", "--allow-empty",
                        "-m", "base"], check=True)
        other = f"{REPO_ID}::{other_repo}"
        other_verification = self.base / "other-verification.json"
        code, _ = self.run_cli(self.record_args(
            repo=other_repo, cwd=other_repo, out=other_verification))
        self.assertEqual(code, 0)
        code, result = self.run_cli(self.closeout_args(
            worktree=other, repo=other_repo, verification=other_verification))
        self.assertEqual(code, 0, result)
        self.assertEqual(result["status"], "archived")
        self.assertNotEqual(result["data"]["archive"]["path"],
                            first["data"]["archive"]["path"])
        self.assertEqual(len((self.root / "index.jsonl").read_text().splitlines()), 2)

    def test_closeout_new_head_for_same_worktree_is_a_new_archive(self):
        self.assertEqual(self.run_cli(self.closeout_args())[0], 0)
        self._git("-c", "user.email=t@t", "-c", "user.name=t",
                  "commit", "-q", "--allow-empty", "-m", "next")
        self.record()
        code, result = self.run_cli(self.closeout_args())
        self.assertEqual(code, 0, result)
        self.assertEqual(result["status"], "archived")
        self.assertEqual(len((self.root / "index.jsonl").read_text().splitlines()), 2)

    def test_closeout_same_basename_logs_get_digest_targets(self):
        elsewhere = self.base / "elsewhere"
        elsewhere.mkdir()
        other_log = elsewhere / "tests.log"
        other_log.write_text("a different log\n")
        self.record(log=other_log)
        code, result = self.run_cli(self.closeout_args())
        self.assertEqual(code, 0, result)
        directory = Path(result["data"]["archive"]["path"])
        logs = sorted((directory / "logs").iterdir())
        self.assertEqual(len(logs), 2)
        self.assertTrue(all(path.name.endswith("tests.log") for path in logs))
        self.assertTrue(all(len(path.name.split("-")[0]) == 16 for path in logs))
        stored = json.loads((directory / "verification.json").read_text())
        paths = {record["log"]["path"] for record in stored}
        self.assertEqual(len(paths), 2)
        for record in stored:
            evidence.validate_verification(record)

    def test_closeout_record_without_log_blocks(self):
        records = json.loads(self.verification.read_text())
        del records[0]["log"]
        self.write_verification(records)
        code, result = self.run_cli(self.closeout_args())
        self.assertEqual(code, 1)
        self.assertEqual(result["status"], "blocked")
        self.assertEqual(result["errors"][0]["code"], "verification_log_missing")
        self.assertFalse((self.root / "index.jsonl").exists())

    def test_closeout_corrupt_prior_archive_is_not_already_archived(self):
        # Same issue + worktree + HEAD, but the sealed log cannot hash to the recorded
        # digest: the repeat check must not wave this through as already_archived.
        self.seed_archive("issue-233-corrupt-seed",
                          str(self.root / "issue-233-corrupt-seed" / "logs" / "tests.log"),
                          "0" * 64)
        code, result = self.run_cli(self.closeout_args())
        self.assertEqual(code, 0, result)
        self.assertEqual(result["status"], "archived")
        self.assertNotIn("corrupt-seed", result["data"]["archive"]["path"])
        self.assertEqual(len((self.root / "index.jsonl").read_text().splitlines()), 2)

    def test_closeout_prior_archive_with_external_log_path_is_not_already_archived(self):
        # A record whose log.path points outside the archive verifies as a file but is not
        # evidence this archive sealed — the repeat check must reject it.
        self.seed_archive("issue-233-external-seed", str(self.log),
                          closeout.digest(self.log.read_bytes()))
        code, result = self.run_cli(self.closeout_args())
        self.assertEqual(code, 0, result)
        self.assertEqual(result["status"], "archived")
        self.assertNotIn("external-seed", result["data"]["archive"]["path"])
        self.assertEqual(len((self.root / "index.jsonl").read_text().splitlines()), 2)

    def test_closeout_edited_archive_verification_is_not_already_archived(self):
        self.assertEqual(self.run_cli(self.closeout_args())[0], 0)
        archived = next(self.root.glob("issue-233-*"))
        records = json.loads((archived / "verification.json").read_text())
        records[0]["command"] = "edited-after-sealing"
        (archived / "verification.json").write_text(json.dumps(records))
        code, result = self.run_cli(self.closeout_args())
        self.assertEqual(code, 0, result)
        self.assertEqual(result["status"], "archived")
        self.assertNotEqual(Path(result["data"]["archive"]["path"]), archived)

    def test_closeout_dry_run_creates_nothing(self):
        code, result = self.run_cli(self.closeout_args() + ["--dry-run"])
        self.assertEqual(code, 0, result)
        self.assertEqual(result["status"], "planned")
        plan = result["data"]["plan"]
        self.assertEqual({row["path"] for row in plan["files"]},
                         {"report.md", "verification.json", "logs/tests.log"})
        self.assertFalse((self.root / "index.jsonl").exists())
        self.assertEqual(list(self.root.iterdir()), [])

    def test_closeout_repeat_run_reports_already_archived(self):
        self.assertEqual(self.run_cli(self.closeout_args())[0], 0)
        code, result = self.run_cli(self.closeout_args())
        self.assertEqual(code, 0, result)
        self.assertEqual(result["status"], "already_archived")
        self.assertEqual(len((self.root / "index.jsonl").read_text().splitlines()), 1)
        self.assertEqual(len(list(self.root.iterdir())), 2)  # index + one archive dir

    def test_closeout_stale_head_blocks(self):
        self._git("-c", "user.email=t@t", "-c", "user.name=t",
                  "commit", "-q", "--allow-empty", "-m", "next")
        code, result = self.run_cli(self.closeout_args())
        self.assertEqual(code, 1)
        self.assertEqual(result["status"], "blocked")
        self.assertEqual(result["errors"][0]["code"], "verification_stale")
        self.assertFalse((self.root / "index.jsonl").exists())

    def test_closeout_failed_verification_blocks(self):
        self.record(exit_code="1")
        # The failed record is newest for HEAD, so it is the one judged.
        code, result = self.run_cli(self.closeout_args())
        self.assertEqual(code, 1)
        self.assertEqual(result["errors"][0]["code"], "verification_failed")

    def test_closeout_older_passing_record_cannot_hide_a_newer_failure(self):
        self.record(exit_code="1", started_at="3000", finished_at="4000")
        # An older passing record appended afterwards is not the newest run.
        self.record(started_at="1000", finished_at="2000")
        code, result = self.run_cli(self.closeout_args())
        self.assertEqual(code, 1)
        self.assertEqual(result["errors"][0]["code"], "verification_failed")

    def test_closeout_newer_passing_rerun_supersedes_failure(self):
        self.record(exit_code="1", started_at="3000", finished_at="4000")
        self.record(started_at="5000", finished_at="6000")
        code, result = self.run_cli(self.closeout_args())
        self.assertEqual(code, 0, result)
        self.assertEqual(result["status"], "archived")
        stored = json.loads((Path(result["data"]["archive"]["path"])
                             / "verification.json").read_text())
        self.assertEqual(len(stored), 3)

    def test_closeout_selector_for_another_checkout_blocks(self):
        other = f"{REPO_ID}::{self.base / 'elsewhere'}"
        code, result = self.run_cli(self.closeout_args(worktree=other))
        self.assertEqual(code, 1)
        self.assertEqual(result["errors"][0]["code"], "worktree_repo_mismatch")
        self.assertFalse((self.root / "index.jsonl").exists())

    def test_closeout_tampered_log_blocks(self):
        self.log.write_text("tampered\n")
        code, result = self.run_cli(self.closeout_args())
        self.assertEqual(code, 1)
        self.assertEqual(result["status"], "blocked")
        self.assertIn("verification_log", result["errors"][0]["code"])

    def test_closeout_missing_log_blocks(self):
        self.log.unlink()
        code, result = self.run_cli(self.closeout_args())
        self.assertEqual(code, 1)
        self.assertEqual(result["errors"][0]["code"], "verification_log_missing")

    def test_closeout_unverified_index_blocks(self):
        self.assertEqual(self.run_cli(self.closeout_args())[0], 0)
        archived = next(self.root.glob("issue-233-*"))
        shutil.rmtree(archived)
        # Same issue + deleted directory must surface as unverified, not a second archive.
        code, result = self.run_cli(self.closeout_args())
        self.assertEqual(code, 1)
        self.assertEqual(result["errors"][0]["code"], "archive_unverified")

    def test_closeout_extra_files_and_missing_source_gap(self):
        extra = self.base / "extra.txt"
        extra.write_text("evidence\n")
        code, result = self.run_cli(self.closeout_args() + [
            "--file", f"{extra}::evidence/extra.txt",
            "--file", f"{self.base / 'gone.txt'}::evidence/gone.txt"])
        self.assertEqual(code, 0, result)
        self.assertEqual(result["data"]["archive"]["gap_count"], 1)
        directory = Path(result["data"]["archive"]["path"])
        self.assertEqual((directory / "evidence/extra.txt").read_text(), "evidence\n")

    def test_closeout_rejects_verification_target_override(self):
        code, result = self.run_cli(self.closeout_args() + [
            "--file", f"{self.report}::verification.json"])
        self.assertEqual(code, 2)
        self.assertEqual(result["status"], "error")

    def test_output_envelope_shape(self):
        code, result = self.run_cli(self.closeout_args() + ["--dry-run"])
        self.assertEqual(code, 0)
        self.assertEqual(set(result), {"ok", "status", "summary", "data", "errors",
                                      "next_actions"})

    def test_usage_error_is_the_json_envelope_on_stderr(self):
        err = io.StringIO()
        with redirect_stderr(err), self.assertRaises(SystemExit) as ctx:
            closeout.main(["closeout"])
        self.assertEqual(ctx.exception.code, 2)
        payload = json.loads(err.getvalue())
        self.assertEqual(payload["status"], "error")
        self.assertEqual(payload["errors"][0]["code"], "usage_error")
        self.assertEqual(set(payload), {"ok", "status", "summary", "data",
                                        "errors", "next_actions"})

    def test_help_exits_zero(self):
        out = io.StringIO()
        with redirect_stdout(out), self.assertRaises(SystemExit) as ctx:
            closeout.main(["--help"])
        self.assertEqual(ctx.exception.code, 0)
        self.assertIn("closeout", out.getvalue())


class PreflightTests(Fixture):
    """The read-only delivery pre-check (issue #489): worktree identity, the
    primary-checkout boundary, cleanliness, and base/remote facts — every
    failure is a `data.reasons` entry, never a silent pass."""

    def setUp(self):
        super().setUp()
        self.linked = self.base / "linked"
        self._git("worktree", "add", "-q", str(self.linked), "-b", "delivery-branch")

    def preflight(self, *extra, repo=None):
        code, result = self.run_cli(
            ["preflight", "--repo", str(repo or self.linked), *extra])
        self.assertEqual(code, 0, result)
        return result

    def reason_codes(self, result):
        return [reason["code"] for reason in result["data"]["reasons"]]

    def note_codes(self, result):
        return [note["code"] for note in result["data"]["notes"]]

    def test_preflight_linked_clean_worktree_is_ready(self):
        result = self.preflight()
        self.assertEqual(result["status"], "ready")
        self.assertTrue(result["data"]["ready"])
        self.assertEqual(result["data"]["reasons"], [])
        self.assertEqual(result["data"]["head"], self.head)
        self.assertEqual(result["data"]["branch"], "delivery-branch")
        self.assertFalse(result["data"]["detached"])
        self.assertTrue(result["data"]["worktree"]["clean"])
        self.assertEqual(Path(result["data"]["primary"]["path"]).resolve(),
                         self.repo)
        self.assertTrue(result["data"]["primary"]["clean"])

    def test_preflight_primary_checkout_is_rejected(self):
        result = self.preflight(repo=self.repo)
        self.assertEqual(result["status"], "not_ready")
        self.assertFalse(result["data"]["ready"])
        self.assertIn("primary_checkout_selected", self.reason_codes(result))

    def test_preflight_dirty_worktree_and_primary_are_reasons(self):
        (self.linked / "untracked.txt").write_text("dirty\n")
        (self.repo / "primary-dirty.txt").write_text("dirty\n")
        result = self.preflight()
        codes = self.reason_codes(result)
        self.assertFalse(result["data"]["ready"])
        self.assertIn("worktree_dirty", codes)
        self.assertIn("primary_checkout_dirty", codes)
        self.assertEqual(result["data"]["worktree"]["dirty_count"], 1)
        self.assertEqual(result["data"]["primary"]["dirty_count"], 1)

    def test_preflight_missing_repo_is_one_reason(self):
        result = self.preflight(repo=self.base / "absent")
        self.assertEqual(result["status"], "not_ready")
        self.assertEqual(self.reason_codes(result), ["repo_missing"])

    def test_preflight_worktree_selector_cross_check(self):
        match = self.preflight(
            "--worktree", f"{REPO_ID}::{self.linked}")
        self.assertTrue(match["data"]["ready"])
        mismatch = self.preflight(
            "--worktree", f"{REPO_ID}::{self.base / 'other'}")
        self.assertIn("worktree_repo_mismatch", self.reason_codes(mismatch))

    def test_preflight_bad_selector_is_a_contract_error(self):
        code, result = self.run_cli(
            ["preflight", "--repo", str(self.linked), "--worktree", "bare-path"])
        self.assertEqual(code, 2)
        self.assertEqual(result["errors"][0]["code"], "contract_error")

    def test_preflight_base_resolution_and_behind_note(self):
        result = self.preflight("--base", "HEAD")
        self.assertTrue(result["data"]["ready"])
        self.assertEqual(result["data"]["base"]["ahead"], 0)
        self.assertEqual(result["data"]["base"]["behind"], 0)
        missing = self.preflight("--base", "no/such-ref")
        self.assertIn("base_unresolved", self.reason_codes(missing))

        primary_branch = self._git(
            "rev-parse", "--abbrev-ref", "HEAD").strip()
        self._git("-c", "user.email=t@t", "-c", "user.name=t",
                  "commit", "-q", "--allow-empty", "-m", "primary moves on")
        behind = self.preflight("--base", primary_branch)
        self.assertTrue(behind["data"]["ready"])
        self.assertEqual(behind["data"]["base"]["behind"], 1)
        self.assertIn("behind_base", self.note_codes(behind))

    def test_preflight_detached_head_is_a_note_not_a_block(self):
        detached = self.base / "detached"
        self._git("worktree", "add", "-q", "--detach", str(detached))
        result = self.preflight(repo=detached)
        self.assertTrue(result["data"]["ready"])
        self.assertTrue(result["data"]["detached"])
        self.assertIsNone(result["data"]["branch"])
        self.assertIn("detached_head", self.note_codes(result))

    def test_preflight_remote_probe(self):
        unreachable = self.preflight("--remote", "no-such-remote")
        self.assertIn("remote_unreachable", self.reason_codes(unreachable))

        remote_repo = self.base / "remote.git"
        subprocess.run(["git", "init", "-q", "--bare", str(remote_repo)],
                       check=True)
        self._git("remote", "add", "origin", str(remote_repo))
        missing = self.preflight("--remote", "origin")
        self.assertIn("remote_ref_missing", self.reason_codes(missing))
        self.assertTrue(missing["data"]["remote"]["reachable"])

        self._git("push", "-q", "origin", "delivery-branch")
        found = self.preflight("--remote", "origin")
        self.assertTrue(found["data"]["ready"])
        self.assertTrue(found["data"]["remote"]["matched"])
        self.assertEqual(found["data"]["remote"]["ref"],
                         "refs/heads/delivery-branch")


class ReceiptTests(Fixture):
    """The read-only delivery receipt (issue #489): archive lookup + full
    revalidation + terminal `totalCount`, one JSON verdict."""

    def setUp(self):
        super().setUp()
        self.record()

    def receipt(self, *extra):
        code, result = self.run_cli(
            ["receipt", "--root", str(self.root), "--issue", "233", *extra])
        self.assertEqual(code, 0, result)
        return result

    def reason_codes(self, result):
        return [reason["code"] for reason in result["data"].get("reasons", [])]

    def write_terminals(self, payload):
        target = self.base / "terminals.json"
        target.write_text(payload if isinstance(payload, str)
                          else json.dumps(payload))
        return str(target)

    EMPTY_TERMINALS = {"ok": True,
                       "result": {"terminals": [], "totalCount": 0,
                                  "truncated": False}}

    def test_receipt_unknown_archive_is_unverified(self):
        result = self.receipt()
        self.assertEqual(result["status"], "unverified")
        self.assertFalse(result["data"]["verified"])
        self.assertEqual(result["data"]["archive"]["state"], "unknown")
        self.assertIn("archive_unknown", self.reason_codes(result))

    def test_receipt_verified_after_closeout(self):
        self.assertEqual(self.run_cli(self.closeout_args())[0], 0)
        terminals = self.write_terminals(self.EMPTY_TERMINALS)
        result = self.receipt("--head", self.head,
                              "--terminals-json", terminals)
        self.assertEqual(result["status"], "verified")
        self.assertTrue(result["data"]["verified"])
        archive = result["data"]["archive"]
        self.assertEqual(archive["state"], "archived")
        self.assertEqual(len(archive["entries"]), 1)
        self.assertTrue(archive["entries"][0]["intact"])
        self.assertTrue(archive["entries"][0]["verified_for_head"])
        self.assertTrue(result["data"]["sessions"]["clear"])
        self.assertEqual(result["data"]["sessions"]["total_count"], 0)

    def test_receipt_none_declaration_verifies(self):
        delivery_archive.declare_none(
            str(self.root), issue=233, worktree=self.worktree,
            reason="no evidence produced")
        result = self.receipt()
        self.assertEqual(result["status"], "verified")
        self.assertEqual(result["data"]["archive"]["state"], "none")

    def test_receipt_head_mismatch_is_unverified(self):
        self.assertEqual(self.run_cli(self.closeout_args())[0], 0)
        result = self.receipt("--head", "0" * 40)
        self.assertEqual(result["status"], "unverified")
        self.assertIn("archive_head_unverified", self.reason_codes(result))
        self.assertFalse(
            result["data"]["archive"]["entries"][0]["verified_for_head"])

    def test_receipt_corrupt_archive_is_unverified(self):
        self.assertEqual(self.run_cli(self.closeout_args())[0], 0)
        archived = next(self.root.glob("issue-233-*"))
        (archived / "report.md").write_text("tampered\n")
        result = self.receipt()
        self.assertEqual(result["status"], "unverified")
        self.assertIn("archive_corrupt", self.reason_codes(result))
        self.assertFalse(result["data"]["archive"]["entries"][0]["intact"])

    def test_receipt_vanished_archive_is_unverified(self):
        self.assertEqual(self.run_cli(self.closeout_args())[0], 0)
        shutil.rmtree(next(self.root.glob("issue-233-*")))
        result = self.receipt()
        self.assertEqual(result["status"], "unverified")
        self.assertIn("archive_unverified", self.reason_codes(result))

    def test_receipt_sessions_remaining_needs_a_declared_reason(self):
        self.assertEqual(self.run_cli(self.closeout_args())[0], 0)
        busy = self.write_terminals({"ok": True, "result": {
            "terminals": [{"handle": "t1"}, {"handle": "t2"}],
            "totalCount": 2, "truncated": False}})
        result = self.receipt("--terminals-json", busy)
        self.assertEqual(result["status"], "unverified")
        self.assertIn("sessions_remaining", self.reason_codes(result))
        self.assertEqual(result["data"]["sessions"]["total_count"], 2)

        retained = self.receipt("--terminals-json", busy,
                                "--retain-sessions", "trace must stay resumable")
        self.assertEqual(retained["status"], "verified")
        self.assertEqual(retained["data"]["sessions"]["retained"],
                         "trace must stay resumable")

    def test_receipt_invalid_terminal_input_is_a_reason(self):
        self.assertEqual(self.run_cli(self.closeout_args())[0], 0)
        bad = self.write_terminals("{not json")
        result = self.receipt("--terminals-json", bad)
        self.assertIn("terminals_invalid", self.reason_codes(result))
        no_count = self.write_terminals({"ok": True, "result": {}})
        result = self.receipt("--terminals-json", no_count)
        self.assertIn("terminals_invalid", self.reason_codes(result))
        refused = self.write_terminals({"ok": False,
                                        "error": {"code": "runtime_unavailable"}})
        result = self.receipt("--terminals-json", refused)
        self.assertIn("terminals_unavailable", self.reason_codes(result))

    def test_receipt_orca_cli_mode(self):
        delivery_archive.declare_none(
            str(self.root), issue=233, worktree=self.worktree,
            reason="no evidence produced")
        fake = self.base / "fake-orca"
        fake.write_text("#!/bin/sh\nprintf '%s' '" + json.dumps(
            self.EMPTY_TERMINALS) + "'\n")
        fake.chmod(0o755)
        result = self.receipt("--orca", str(fake),
                              "--terminal-worktree", self.worktree)
        self.assertEqual(result["status"], "verified")
        self.assertEqual(result["data"]["sessions"]["source"], "orca")
        self.assertEqual(result["data"]["sessions"]["worktree"], self.worktree)

    def test_receipt_contract_errors(self):
        code, result = self.run_cli(["receipt", "--root", str(self.root)])
        self.assertEqual(code, 2)
        self.assertEqual(result["status"], "error")
        for extra in (["--head", "xyz"],
                      ["--retain-sessions", "why"],
                      ["--terminals-json", "x", "--orca", "y"],
                      ["--orca", "y"],
                      ["--terminal-worktree", "sel"]):
            code, result = self.run_cli(
                ["receipt", "--root", str(self.root), "--issue", "233", *extra])
            self.assertEqual(code, 2, extra)
            self.assertEqual(result["status"], "error", extra)

    def test_receipt_writes_nothing(self):
        self.assertEqual(self.run_cli(self.closeout_args())[0], 0)
        index = (self.root / "index.jsonl").read_bytes()
        before = sorted(p.name for p in self.root.iterdir())
        self.receipt("--head", self.head)
        self.assertEqual((self.root / "index.jsonl").read_bytes(), index)
        self.assertEqual(sorted(p.name for p in self.root.iterdir()), before)


if __name__ == "__main__":
    unittest.main()
