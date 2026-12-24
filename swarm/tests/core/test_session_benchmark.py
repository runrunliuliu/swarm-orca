"""Offline contract tests for evals/session_benchmark.py.

Pins the session-log normalization contract (tool_call/turn/meta records,
wall-clock and turn derivation, absent-fields-stay-unknown), the arm loaders
(results files, ``--record`` products, auto-detected logs) and the fail-closed
A/B comparison: unknown metrics are null, never 0; empty or ungraded arms are
flagged ``insufficient_evidence``; drifted questions are flagged
``question_drifted``. A throwaway question bank plus a temp repo dir prove
the engine is repository-agnostic. No model is ever invoked.
"""

import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path

from evals import score_counterfactual as scorer
from evals import session_benchmark as bench

REPO_ROOT = Path(__file__).resolve().parents[3]
BANK_PATH = REPO_ROOT / "swarm" / "evals" / "counterfactual_questions.json"


def _bank():
    return {"schema_version": 1, "suite_version": 1, "questions": [
        {"id": "Q-A", "category": "map", "kind": "static_invariant",
         "origin": "authored", "status": "active", "prompt": "p",
         "grading": {"must_contain": ["alpha"], "forbidden": [],
                     "fatal": [], "any_of": []},
         "evidence_pins": []},
        {"id": "Q-B", "category": "state", "kind": "static_invariant",
         "origin": "session_mined", "status": "active", "prompt": "p",
         "grading": {"must_contain": ["beta"], "forbidden": [],
                     "fatal": [], "any_of": []},
         "evidence_pins": []},
    ]}


def _write_jsonl(path, records):
    path.write_text("".join(json.dumps(r) + "\n" for r in records),
                    encoding="utf-8")
    return path


def _write_json(path, data):
    path.write_text(json.dumps(data), encoding="utf-8")
    return path


class NormalizeTests(unittest.TestCase):
    def test_jsonl_session_normalizes_runs_and_wall_time(self):
        with tempfile.TemporaryDirectory() as tmp:
            log = _write_jsonl(Path(tmp) / "s.jsonl", [
                {"type": "meta", "run_id": "r1", "model": "m", "effort": "low",
                 "started_at": 1000, "finished_at": 1060},
                {"type": "turn"},
                {"type": "tool_call", "tool": "Bash",
                 "input": {"command": "rg -n foo swarm/"}},
                {"type": "tool_call", "tool": "Read",
                 "input": {"file_path": "swarm/x.py", "offset": 1,
                           "limit": 10}},
                {"type": "turn"},
                {"type": "tool_call", "tool": "Read",
                 "input": {"file_path": "swarm/x.py", "offset": 1,
                           "limit": 10}},
                {"type": "mystery"},
            ])
            run = bench.normalize_session(log)
        self.assertEqual(run["run_id"], "r1")
        self.assertEqual(run["model"], "m")
        self.assertEqual(len(run["tool_calls"]), 3)
        self.assertEqual(run["turns"], 2)
        self.assertEqual(run["wall_seconds"], 60.0)
        self.assertEqual(run["_skipped_records"], 1)

    def test_timestamp_span_and_turn_markers(self):
        with tempfile.TemporaryDirectory() as tmp:
            log = _write_jsonl(Path(tmp) / "s.jsonl", [
                {"type": "tool_call", "tool": "Bash", "command": "git grep x",
                 "ts": 500},
                {"type": "turn"},
                {"type": "tool_call", "tool": "Bash", "command": "ls",
                 "ts": 530},
            ])
            run = bench.normalize_session(log)
        self.assertEqual(run["turns"], 1)
        self.assertEqual(run["wall_seconds"], 30.0)

    def test_absent_fields_stay_unknown(self):
        with tempfile.TemporaryDirectory() as tmp:
            log = _write_jsonl(Path(tmp) / "s.jsonl", [
                {"type": "tool_call", "tool": "Bash", "command": "ls"},
            ])
            run = bench.normalize_session(log)
        self.assertNotIn("turns", run)
        self.assertNotIn("wall_seconds", run)
        self.assertEqual(len(run["tool_calls"]), 1)

    def test_meta_only_log_does_not_fabricate_zero_costs(self):
        with tempfile.TemporaryDirectory() as tmp:
            log = _write_jsonl(Path(tmp) / "s.jsonl", [
                {"type": "meta", "run_id": "m1",
                 "answers": {"Q-A": "alpha"}},
            ])
            run = bench.normalize_session(log)
            arm = bench.arm_summary([run], [_bank()], Path(tmp))
        self.assertNotIn("tool_calls", run)
        self.assertIsNone(arm["search_cost.p50"])
        self.assertIsNone(arm["reads_total"])
        self.assertIn("search_cost.p50", arm["unknown_metrics"])

    def test_meta_may_declare_explicit_empty_tool_calls(self):
        with tempfile.TemporaryDirectory() as tmp:
            log = _write_jsonl(Path(tmp) / "s.jsonl", [
                {"type": "meta", "run_id": "m2", "tool_calls": []},
            ])
            run = bench.normalize_session(log)
        self.assertEqual(run["tool_calls"], [])

    def test_bare_tool_records_and_json_document(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = _write_json(Path(tmp) / "s.json", {
                "records": [
                    {"tool": "grep", "input": {"pattern": "foo"}},
                    {"type": "turn"},
                    {"type": "meta", "answers": {"Q-A": "alpha"}},
                ]})
            run = bench.normalize_records(bench.iter_log_records(path))
        self.assertEqual(len(run["tool_calls"]), 1)
        self.assertEqual(run["turns"], 1)
        self.assertEqual(run["answers"], {"Q-A": "alpha"})


class LoadArmTests(unittest.TestCase):
    def test_results_record_and_log_kinds(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp = Path(tmp)
            results = _write_json(tmp / "runs.json", {"runs": [
                {"run_id": "a", "answers": {"Q-A": "alpha"},
                 "tool_calls": []}]})
            record = _write_json(tmp / "rec.json", {
                "record_version": 1,
                "runs": [{"run_id": "a", "results": "runs.json"}]})
            log = _write_jsonl(tmp / "s.jsonl", [
                {"type": "tool_call", "tool": "Bash", "command": "rg x"}])
            via_record = bench.load_arm([f"record:{record}"])
            via_results = bench.load_arm([str(results)])
            via_log = bench.load_arm([f"log:{log}"])
            auto = bench.load_arm([str(log)])
        self.assertEqual(len(via_record), 1)
        self.assertEqual(via_record[0]["run_id"], "a")
        self.assertEqual(len(via_results), 1)
        self.assertEqual(len(via_log), 1)
        self.assertEqual(len(auto), 1)
        self.assertIn("tool_calls", auto[0])

    def test_record_expands_each_pointer_to_one_run(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp = Path(tmp)
            _write_json(tmp / "runs.json", {"runs": [
                {"run_id": "a", "answers": {"Q-A": "alpha"},
                 "tool_calls": []},
                {"run_id": "b", "answers": {"Q-A": "beta"},
                 "tool_calls": []}]})
            record = _write_json(tmp / "rec.json", {
                "record_version": 1,
                "runs": [{"run_id": "a", "results": "runs.json"},
                         {"run_id": "b", "results": "runs.json"}]})
            runs = bench.load_arm([f"record:{record}"])
            self.assertEqual([r["run_id"] for r in runs], ["a", "b"])
            missing = _write_json(tmp / "bad.json", {
                "record_version": 1,
                "runs": [{"run_id": "zz", "results": "runs.json"}]})
            with self.assertRaises(ValueError):
                bench.load_arm([f"record:{missing}"])

    def test_cli_runs_without_pythonpath(self):
        script = REPO_ROOT / "swarm" / "evals" / "session_benchmark.py"
        env = {k: v for k, v in os.environ.items()
               if k not in ("PYTHONPATH", "SWARM_WORKER_PROFILES")}
        completed = subprocess.run(
            [sys.executable, "-B", str(script), "--help"],
            capture_output=True, text=True, env=env, timeout=60)
        self.assertEqual(completed.returncode, 0, completed.stderr)


class CompareTests(unittest.TestCase):
    def _arm(self, runs, repo_dir):
        return bench.arm_summary(runs, [_bank()], repo_dir)

    def test_deterministic_ab_table(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp)
            baseline_runs = [
                {"run_id": "b1", "answers": {"Q-A": "alpha", "Q-B": "beta"},
                 "turns": 10, "wall_seconds": 100.0,
                 "tool_calls": [
                     {"tool": "Bash", "input": {"command": "rg a"}},
                     {"tool": "Bash", "input": {"command": "rg b"}},
                     {"tool": "Read", "input": {"file_path": "x.py"}},
                     {"tool": "Read", "input": {"file_path": "x.py"}},
                 ]},
                {"run_id": "b2", "answers": {"Q-A": "alpha"},
                 "turns": 20, "wall_seconds": 200.0,
                 "tool_calls": [
                     {"tool": "Bash", "input": {"command": "find ."}}]},
            ]
            treatment_runs = [
                {"run_id": "t1", "answers": {"Q-A": "alpha", "Q-B": "beta"},
                 "turns": 4, "wall_seconds": 40.0,
                 "tool_calls": [
                     {"tool": "Read", "input": {"file_path": "ORIENTATION.md"}},
                     {"tool": "Read", "input": {"file_path": "x.py",
                                                "offset": 1, "limit": 5}},
                 ]},
            ]
            baseline = self._arm(baseline_runs, repo)
            treatment = self._arm(treatment_runs, repo)
            result = bench.compare_arms(baseline, treatment)
        self.assertEqual(baseline["runs"], 2)
        self.assertEqual(baseline["graded_cells"], 3)  # b2 misses Q-B
        self.assertAlmostEqual(baseline["pass_rate"], 3 / 3)
        # searches: b1=2, b2=1 -> p50=1.5 mean=1.5; t1=0
        self.assertEqual(baseline["search_cost.p50"], 1.5)
        self.assertEqual(baseline["search_cost.mean"], 1.5)
        self.assertEqual(treatment["search_cost.p50"], 0)
        # reads: b1=2 (1 dup), b2=0 -> total 2, dup 1; t1=2, dup 0
        self.assertEqual(baseline["reads_total"], 2)
        self.assertEqual(baseline["duplicate_reads_total"], 1)
        self.assertEqual(treatment["reads_total"], 2)
        self.assertEqual(treatment["duplicate_reads_total"], 0)
        self.assertEqual(baseline["turns_mean"], 15.0)
        self.assertEqual(treatment["wall_seconds_mean"], 40.0)
        delta = result["delta"]
        self.assertEqual(delta["search_cost.p50"], -1.5)
        self.assertEqual(delta["turns_mean"], -11.0)
        self.assertEqual(delta["pass_rate"], 0.0)
        self.assertEqual(result["flags"], [])

    def test_missing_tool_calls_is_unknown_never_zero(self):
        with tempfile.TemporaryDirectory() as tmp:
            runs = [{"run_id": "x", "answers": {"Q-A": "alpha"}}]
            arm = self._arm(runs, Path(tmp))
        self.assertIsNone(arm["search_cost.p50"])
        self.assertIsNone(arm["search_cost.mean"])
        self.assertIsNone(arm["reads_total"])
        self.assertIsNone(arm["duplicate_reads_total"])
        self.assertIsNone(arm["turns_mean"])
        self.assertIsNone(arm["wall_seconds_mean"])
        self.assertIn("search_cost.p50", arm["unknown_metrics"])
        # An explicit empty list IS a known zero.
        with tempfile.TemporaryDirectory() as tmp:
            arm = self._arm(
                [{"run_id": "x", "answers": {"Q-A": "alpha"},
                  "tool_calls": []}], Path(tmp))
        self.assertEqual(arm["search_cost.p50"], 0)
        self.assertEqual(arm["reads_total"], 0)

    def test_duplicate_reads_keep_meaningful_leading_dots(self):
        with tempfile.TemporaryDirectory() as tmp:
            arm = self._arm(
                [{"run_id": "x", "answers": {"Q-A": "alpha"},
                  "tool_calls": [
                      {"tool": "Read", "path": ".env"},
                      {"tool": "Read", "path": "env"},
                      {"tool": "Read", "path": "./swarm/a.py"},
                      {"tool": "Read", "path": "swarm/a.py"}]}],
                Path(tmp))
        self.assertEqual(arm["reads_total"], 4)
        self.assertEqual(arm["duplicate_reads_total"], 1)

    def test_insufficient_evidence_and_drift_flags(self):
        with tempfile.TemporaryDirectory() as tmp:
            empty = self._arm([], Path(tmp))
            no_answers = self._arm([{"run_id": "x"}], Path(tmp))
            drifted_bank = {"schema_version": 1, "suite_version": 1,
                            "questions": [{"id": "Q-D", "category": "map",
                                           "kind": "static_invariant",
                                           "origin": "authored",
                                           "status": "active", "prompt": "p",
                                           "grading": {"must_contain": ["x"],
                                                       "forbidden": [],
                                                       "fatal": [],
                                                       "any_of": []},
                                           "evidence_pins": [
                                               {"path": "nope.py"}]}]}
            drifted = bench.arm_summary(
                [{"run_id": "d", "answers": {"Q-D": "x"}}],
                [drifted_bank], Path(tmp))
        result = bench.compare_arms(empty, no_answers)
        self.assertIn("insufficient_evidence", result["flags"])
        self.assertIsNone(result["delta"]["pass_rate"])
        result = bench.compare_arms(no_answers, drifted)
        self.assertIn("insufficient_evidence", result["flags"])
        self.assertIn("question_drifted", result["flags"])
        self.assertEqual(drifted["drifted_count"], 1)
        self.assertEqual(drifted["graded_cells"], 0)

    def test_external_bank_and_repo_dir_reuse(self):
        """A private bank + non-swarm repo dir runs the same engine."""
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp) / "other-repo"
            repo.mkdir()
            (repo / "ORIENTATION.md").write_text(
                "| `f` | `a.py:1-5` |\n", encoding="utf-8")
            questions = Path(tmp) / "questions.json"
            _write_json(questions, {"schema_version": 1, "suite_version": 3,
                                    "questions": [
                                        {"id": "Q-X", "category": "map",
                                         "kind": "static_invariant",
                                         "origin": "session_mined",
                                         "status": "active", "prompt": "p",
                                         "grading": {"must_contain": ["hit"],
                                                     "forbidden": [],
                                                     "fatal": [],
                                                     "any_of": []},
                                         "evidence_pins": []}]})
            banks = [scorer.load_questions(questions)]
            runs = [{"run_id": "o", "answers": {"Q-X": "hit"},
                     "tool_calls": [{"tool": "Read",
                                     "input": {"file_path": "a.py",
                                               "offset": 2, "limit": 3}}]}]
            arm = bench.arm_summary(runs, banks, repo)
        self.assertEqual(arm["pass_rate"], 1.0)
        # The orientation-guided read costs 0 searches.
        self.assertEqual(arm["search_cost.p50"], 0)
        self.assertEqual(arm["reads_total"], 1)

    def test_cli_compare_end_to_end(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp = Path(tmp)
            base = _write_json(tmp / "base.json", {"runs": [
                {"run_id": "b", "answers": {"Q-A": "alpha"},
                 "tool_calls": [{"tool": "Bash",
                                 "input": {"command": "rg z"}}]}]})
            treat = _write_json(tmp / "treat.json", {"runs": [
                {"run_id": "t", "answers": {"Q-A": "alpha"},
                 "tool_calls": []}]})
            out = tmp / "cmp.json"
            code = bench.main([
                "compare", "--questions", str(BANK_PATH),
                "--repo-dir", str(REPO_ROOT),
                "--baseline", str(base), "--treatment", str(treat),
                "--out", str(out)])
            data = json.loads(out.read_text(encoding="utf-8"))
        self.assertEqual(code, 0)
        self.assertEqual(data["baseline"]["metrics"]["runs"], 1)
        self.assertEqual(data["delta"]["search_cost.p50"], -1)

    def test_cli_normalize(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp = Path(tmp)
            log = _write_jsonl(tmp / "s.jsonl", [
                {"type": "meta", "run_id": "s1"},
                {"type": "turn"},
                {"type": "tool_call", "tool": "Bash", "command": "rg q"},
            ])
            out = tmp / "runs.json"
            code = bench.main(["normalize", "--log", str(log),
                               "--out", str(out)])
            data = json.loads(out.read_text(encoding="utf-8"))
        self.assertEqual(code, 0)
        self.assertEqual(data["runs"][0]["run_id"], "s1")
        self.assertEqual(data["runs"][0]["turns"], 1)


if __name__ == "__main__":
    unittest.main()
