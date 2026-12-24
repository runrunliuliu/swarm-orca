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


if __name__ == "__main__":
    unittest.main()
