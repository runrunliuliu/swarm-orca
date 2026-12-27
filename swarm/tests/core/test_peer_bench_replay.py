"""peer_bench.replay: offline ladder replay, abnormal outcomes, SHA256 read-back."""

import hashlib
import json
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

from peer_bench import replay as bench_replay
from peer_swarm.errors import Refusal

HARNESS = '''\
import json, sys, time
from pathlib import Path
workdir = Path(sys.argv[1])
mode = (workdir / "bench_mode.txt").read_text().strip()
if mode.startswith("ok "):
    p, t = mode.split()[1].split("/")
    print(json.dumps({"passed": int(p), "total": int(t)}))
elif mode == "exit3":
    sys.exit(3)
elif mode == "badjson":
    print("this is not json")
elif mode == "sleep":
    time.sleep(30)
else:
    sys.exit(2)
'''


def _git(repo, *args):
    result = subprocess.run(["git", "-C", str(repo), *args],
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if result.returncode != 0:
        raise AssertionError(f"git {' '.join(args)} failed: "
                             f"{result.stderr.decode()}")
    return result.stdout


def _sha(repo, rev="HEAD"):
    return _git(repo, "rev-parse", rev).decode().strip()


class ReplayFixture:
    """One bare repo + journal + hidden_eval shared by the read-only assertions."""

    def __init__(self, root):
        self.root = Path(root)
        self.root.mkdir(parents=True, exist_ok=True)
        self._build_repo()
        self._build_journal()
        self._build_hidden_eval()
        self.plan = self.root / "plan.json"
        self.plan.write_text(json.dumps({"arm": "A1", "note": "stub plan"}))
        self.out = self.root / "evidence"
        self.report = bench_replay.replay(
            repo=self.repo, integrator_jsonl=self.journal,
            hidden_eval=self.hidden, arm="A1", plan=self.plan,
            out_dir=self.out, baseline_sha=self.shares[0][1])

    def _build_repo(self):
        self.repo = self.root / "repo.git"
        subprocess.run(["git", "init", "-q", "--bare", str(self.repo)],
                       check=True)
        work = self.root / "work"
        work.mkdir()
        _git(work, "init", "-q", "-b", "main")
        _git(work, "config", "user.email", "bench@example.invalid")
        _git(work, "config", "user.name", "bench")
        self.shares = []
        modes = ["ok 3/4", "ok 4/4", "exit3", "badjson", "sleep"]
        for index, mode in enumerate(modes):
            (work / "bench_mode.txt").write_text(mode + "\n")
            (work / f"feature_{index}.txt").write_text(f"change {index}\n")
            _git(work, "add", "-A")
            _git(work, "commit", "-qm", f"merge {index}")
            self.shares.append((index, _sha(work)))
        _git(work, "remote", "add", "origin", str(self.repo))
        _git(work, "push", "-q", "origin", "main")

    def _build_journal(self):
        lines = []
        stamps = ["2026-12-27T10:00:00+00:00", "2026-12-27T10:30:00+00:00",
                  "2026-12-27T11:00:00+00:00", "2026-12-27T11:30:00+00:00",
                  "2026-12-27T12:00:00+00:00", "2026-12-27T12:30:00+00:00"]
        usages = [{"tokens": 1000, "coverage": "exact"},
                  {"tokens": 2500, "coverage": "exact"},
                  {"tokens": None, "coverage": "unknown"},
                  {"tokens": 4000, "coverage": "partial"},
                  {"tokens": 6000, "coverage": "exact"},
                  {"tokens": 8000, "coverage": "exact"}]
        shas = [self.shares[0][1], self.shares[1][1], self.shares[2][1],
                self.shares[3][1], self.shares[4][1], self.shares[0][1]]
        for index, (sha, stamp, usage) in enumerate(zip(shas, stamps, usages)):
            lines.append(json.dumps({
                "type": "merge_ok", "observedAt": stamp, "newMainSha": sha,
                "sourceBranch": f"peer/m{index}", "sourceSha": "b" * 40,
                "verifyDurationMs": 1200 + index,
                "cumulativeUsageSnapshot": usage}))
        lines.append(json.dumps({"type": "merge_fail", "observedAt": stamps[0],
                                 "newMainSha": "c" * 40, "reason": "verify_failed"}))
        lines.append(json.dumps({"type": "merge_ok", "observedAt": "not-a-time",
                                 "newMainSha": self.shares[1][1]}))
        lines.append(json.dumps({"type": "merge_ok", "observedAt": stamps[1],
                                 "newMainSha": "zz-not-a-sha"}))
        lines.append("{torn json")
        self.journal = self.root / "integrator.jsonl"
        self.journal.write_text("\n".join(lines) + "\n")

    def _build_hidden_eval(self):
        self.hidden = self.root / "hidden_eval"
        self.hidden.mkdir()
        (self.hidden / "harness.py").write_text(HARNESS)
        (self.hidden / "manifest.json").write_text(json.dumps({
            "schemaVersion": 1,
            "harnessArgv": ["python3", "{hiddenEval}/harness.py", "{workdir}"],
            "limits": {"cpuSeconds": 30, "memoryBytes": 1073741824,
                       "wallSeconds": 3, "outputBytes": 65536},
            "threads": 1}))


class ReplayOfflineTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(cls.temp.cleanup)
        cls.fx = ReplayFixture(cls.temp.name)

    def test_ladder_points_cover_every_merge_ok_in_journal_order(self):
        points = self.fx.report["points"]
        # 5 journal merge_ok + 1 cached duplicate + 1 prepended baseline
        self.assertEqual(len(points), 7)
        self.assertEqual([p["newMainSha"] for p in points[1:]],
                         [self.fx.shares[i][1] for i in (0, 1, 2, 3, 4, 0)])
        self.assertEqual([p["index"] for p in points], list(range(7)))
        self.assertTrue(points[0]["baseline"])
        self.assertEqual(points[1]["observedAt"], "2026-12-27T10:00:00+00:00")

    def test_pass_rate_ladder_and_token_ladder(self):
        points = self.fx.report["points"]
        rates = [p["passRate"] for p in points]
        self.assertEqual(rates[1], 0.75)
        self.assertEqual(rates[2], 1.0)
        self.assertIsNone(rates[3])   # harness_error
        self.assertIsNone(rates[4])   # output_invalid
        self.assertIsNone(rates[5])   # timeout
        self.assertEqual(rates[6], 0.75)  # cached repeat of the same SHA
        # the baseline SHA collides with journal points 1 and 6: both are
        # cache hits rebuilt from their own meta — no baseline/sourceBranch leak
        self.assertTrue(points[1]["cached"])
        self.assertTrue(points[6]["cached"])
        self.assertNotIn("baseline", points[1])
        self.assertNotIn("baseline", points[6])
        self.assertEqual(points[1]["sourceBranch"], "peer/m0")
        self.assertEqual(points[6]["sourceBranch"], "peer/m5")
        self.assertEqual(points[1]["tokens"], 1000)
        self.assertEqual(points[6]["tokens"], 8000)
        self.assertEqual([p["tokens"] for p in points[1:]],
                         [1000, 2500, None, 4000, 6000, 8000])
        self.assertEqual([p["coverage"] for p in points[1:]],
                         ["exact", "exact", "unknown", "partial",
                          "exact", "exact"])
        # unknown-never-zero: the unmeasured generation keeps tokens=None
        self.assertIsNone(points[3]["tokens"])
        self.assertEqual(self.fx.report["summary"]["finalPassRate"], 0.75)

    def test_abnormal_outcomes_are_recorded_and_the_batch_continues(self):
        points = self.fx.report["points"]
        self.assertEqual(points[3]["outcome"], "harness_error")
        self.assertEqual(points[3]["exitCode"], 3)
        self.assertEqual(points[4]["outcome"], "output_invalid")
        self.assertEqual(points[4]["exitCode"], 0)
        self.assertEqual(points[5]["outcome"], "timeout")
        self.assertTrue(points[5]["wallSeconds"] <= 10)
        self.assertEqual(points[0]["outcome"], "ok")
        self.assertEqual(points[0]["passRate"], 0.75)

    def test_skipped_journal_records_are_reported_with_reasons(self):
        skipped = self.fx.report["skipped"]
        reasons = sorted(entry["reason"] for entry in skipped)
        self.assertEqual(reasons,
                         ["newMainSha_invalid", "not_json", "observedAt_invalid"])
        self.assertEqual(self.fx.report["summary"]["skipped"], 3)
        self.assertEqual(self.fx.report["summary"]["mergeOk"], 6)

    def test_report_binds_plan_hash_arm_and_frozen_shas(self):
        report = self.fx.report
        expected = hashlib.sha256(self.fx.plan.read_bytes()).hexdigest()
        self.assertEqual(report["planSha256"], expected)
        self.assertEqual(report["arm"], "A1")
        self.assertEqual(report["baselineSha"], self.fx.shares[0][1])
        self.assertEqual(report["kind"], "peer-bench-replay")

    def test_every_point_has_an_eval_json_and_manifest_covers_all_files(self):
        out = self.fx.out
        evals = sorted((out / "evals").glob("*.json"))
        self.assertEqual(len(evals), 7)
        doc = json.loads(evals[3].read_text())
        self.assertEqual(doc["outcome"], "harness_error")
        self.assertEqual(doc["process"]["exitCode"], 3)
        manifest = json.loads((out / "manifest.json").read_text())
        names = {entry["path"] for entry in manifest["files"]}
        self.assertEqual(names, {"replay-report.json"}
                         | {f"evals/{i:04d}.json" for i in range(7)})

    def test_verify_archive_read_back_passes_and_detects_tampering(self):
        result = bench_replay.verify_archive(self.fx.out)
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["checked"], 8)
        self.assertEqual(result["mismatches"], [])
        self.assertEqual(result["unlisted"], [])

        copy = Path(self.fx.root) / "evidence-copy"
        shutil.copytree(self.fx.out, copy)
        target = copy / "evals" / "0003.json"
        doc = json.loads(target.read_text())
        doc["outcome"] = "ok"
        target.write_text(json.dumps(doc))
        tampered = bench_replay.verify_archive(copy)
        self.assertFalse(tampered["ok"])
        self.assertEqual(tampered["mismatches"][0]["path"], "evals/0003.json")

    def test_verify_archive_detects_missing_and_unlisted_files(self):
        copy = Path(self.fx.root) / "evidence-missing"
        shutil.copytree(self.fx.out, copy)
        (copy / "evals" / "0000.json").unlink()
        (copy / "extra.txt").write_text("unlisted")
        result = bench_replay.verify_archive(copy)
        self.assertFalse(result["ok"])
        self.assertIn("evals/0000.json", result["missing"])
        self.assertIn("extra.txt", result["unlisted"])

    def test_verify_archive_fails_on_unlisted_file_alone(self):
        copy = Path(self.fx.root) / "evidence-unlisted"
        shutil.copytree(self.fx.out, copy)
        (copy / "stray.bin").write_bytes(b"x")
        result = bench_replay.verify_archive(copy)
        self.assertFalse(result["ok"])
        self.assertEqual(result["mismatches"], [])
        self.assertEqual(result["missing"], [])
        self.assertEqual(result["unlisted"], ["stray.bin"])


class ReplayRefusalTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(cls.temp.cleanup)
        cls.root = Path(cls.temp.name)
        cls.fx = ReplayFixture(cls.root / "fx")
        cls._counter = 0

    def _replay(self, **overrides):
        type(self)._counter += 1
        out = self.root / f"out-{type(self)._counter}"
        kwargs = dict(repo=self.fx.repo,
                      integrator_jsonl=self.fx.journal,
                      hidden_eval=self.fx.hidden, arm="A1",
                      plan=self.fx.plan, out_dir=out)
        kwargs.update(overrides)
        return bench_replay.replay(**kwargs), out

    def test_existing_output_dir_is_refused(self):
        with self.assertRaises(Refusal) as raised:
            bench_replay.replay(repo=self.fx.repo,
                                integrator_jsonl=self.fx.journal,
                                hidden_eval=self.fx.hidden, arm="A1",
                                plan=self.fx.plan, out_dir=self.fx.out)
        self.assertEqual(raised.exception.code,
                         "peer_bench_replay_output_exists")

    def test_unknown_arm_is_refused(self):
        with self.assertRaises(Refusal) as raised:
            self._replay(arm="C3")
        self.assertEqual(raised.exception.code, "peer_bench_replay_arm_invalid")

    def test_non_repo_is_refused(self):
        with self.assertRaises(Refusal) as raised:
            self._replay(repo=self.root)
        self.assertEqual(raised.exception.code, "peer_bench_replay_repo_invalid")

    def test_empty_journal_without_baseline_is_refused(self):
        empty = self.root / "empty.jsonl"
        empty.write_text(json.dumps({"type": "merge_fail"}) + "\n")
        with self.assertRaises(Refusal) as raised:
            self._replay(integrator_jsonl=empty)
        self.assertEqual(raised.exception.code, "peer_bench_replay_empty")

    def test_missing_sha_records_archive_failed_not_a_crash(self):
        journal = self.root / "missing.jsonl"
        journal.write_text(json.dumps({
            "type": "merge_ok", "observedAt": "2026-12-27T09:00:00+00:00",
            "newMainSha": "0" * 40,
            "cumulativeUsageSnapshot": {"tokens": 5, "coverage": "exact"}}) + "\n")
        report, out = self._replay(integrator_jsonl=journal)
        self.assertEqual(report["points"][0]["outcome"], "archive_failed")
        self.assertIsNone(report["points"][0]["passRate"])
        result = bench_replay.verify_archive(out)
        self.assertTrue(result["ok"])

    def test_bad_baseline_sha_is_refused(self):
        with self.assertRaises(Refusal) as raised:
            self._replay(baseline_sha="not-a-sha")
        self.assertEqual(raised.exception.code,
                         "peer_bench_replay_baseline_invalid")

    def test_baseline_only_mode_needs_no_journal(self):
        report, _out = self._replay(integrator_jsonl=None,
                                    baseline_sha=self.fx.shares[1][1])
        self.assertEqual(len(report["points"]), 1)
        point = report["points"][0]
        self.assertTrue(point["baseline"])
        self.assertIsNone(point["tokens"])
        self.assertEqual(point["coverage"], "unknown")
        self.assertEqual(point["outcome"], "ok")
        self.assertEqual(point["passRate"], 1.0)
        self.assertIsNone(report["integratorJsonl"])

    def test_missing_journal_and_baseline_is_refused(self):
        with self.assertRaises(Refusal) as raised:
            self._replay(integrator_jsonl=None)
        self.assertEqual(raised.exception.code, "peer_bench_replay_empty")

    def test_unreadable_plan_is_a_typed_refusal(self):
        with self.assertRaises(Refusal) as raised:
            self._replay(plan=self.root / "does-not-exist.json")
        self.assertEqual(raised.exception.code,
                         "peer_bench_replay_input_unreadable")
        self.assertEqual(raised.exception.details["field"], "plan")

    def test_manifest_requires_workdir_placeholder(self):
        hidden = self.root / "bad_hidden"
        hidden.mkdir()
        (hidden / "manifest.json").write_text(json.dumps({
            "schemaVersion": 1, "harnessArgv": ["python3", "run.py"],
            "limits": {"cpuSeconds": 1, "memoryBytes": 1048576,
                       "wallSeconds": 1, "outputBytes": 1024}}))
        with self.assertRaises(Refusal) as raised:
            bench_replay.load_manifest(hidden)
        self.assertEqual(raised.exception.code,
                         "peer_bench_replay_manifest_invalid")

    def test_shipped_example_manifest_loads(self):
        example = Path(__file__).resolve().parents[2] / "peer_bench" / \
            "hidden_eval_example"
        manifest = bench_replay.load_manifest(example)
        self.assertEqual(manifest["limits"]["wallSeconds"], 300)


class ReplayCliTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(cls.temp.cleanup)
        cls.root = Path(cls.temp.name)
        cls.fx = ReplayFixture(cls.root / "fx")

    def test_main_run_mode_and_verify_mode(self):
        out = self.root / "cli-out"
        code = bench_replay.main([
            "--repo", str(self.fx.repo),
            "--integrator-jsonl", str(self.fx.journal),
            "--hidden-eval", str(self.fx.hidden),
            "--arm", "B", "--plan", str(self.fx.plan),
            "--out", str(out)])
        self.assertEqual(code, 0)
        report = json.loads((out / "replay-report.json").read_text())
        self.assertEqual(report["arm"], "B")
        code = bench_replay.main(["--verify", str(out)])
        self.assertEqual(code, 0)

    def test_main_verify_failure_exit_code(self):
        copy = self.root / "cli-tampered"
        shutil.copytree(self.fx.out, copy)
        (copy / "replay-report.json").write_text("{}")
        code = bench_replay.main(["--verify", str(copy)])
        self.assertEqual(code, 1)

    def test_main_missing_run_args_is_a_refusal(self):
        code = bench_replay.main(["--repo", str(self.fx.repo)])
        self.assertEqual(code, 2)


if __name__ == "__main__":
    unittest.main()
