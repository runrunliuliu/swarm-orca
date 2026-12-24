"""Offline contract tests for the M0 counterfactual eval suite (swarm/evals/).

Pins the question bank's schema and evidence anchors against this checkout,
and the grader's deterministic behaviour: pass/fail/fatal/missing cells,
pass^k aggregation, dynamic oracles resolving against --repo-dir, drift
reporting and the search-cost process-tax counter. No model is ever invoked.
"""

import io
import json
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path

from evals import score_counterfactual as scorer

REPO_ROOT = Path(__file__).resolve().parents[3]
BANK_PATH = REPO_ROOT / "swarm" / "evals" / "counterfactual_questions.json"


def _bank():
    return scorer.load_questions(BANK_PATH)


def _questions():
    return {q["id"]: q for q in scorer.iter_questions(_bank())}


def _run(answers, **extra):
    run = {"run_id": "r1", "answers": answers}
    run.update(extra)
    return run


class QuestionBankTests(unittest.TestCase):
    def test_bank_shape_and_coverage(self):
        bank = _bank()
        questions = scorer.iter_questions(bank)
        self.assertGreaterEqual(len(questions), 15)
        self.assertLessEqual(len(questions), 40)
        self.assertEqual(len({q["id"] for q in questions}), len(questions))
        for category in scorer.QUESTION_CATEGORIES:
            self.assertGreaterEqual(
                sum(1 for q in questions if q["category"] == category), 5,
                f"category {category} must hold at least 5 questions")
        for question in questions:
            self.assertIn(question["status"], scorer.QUESTION_STATUSES)
            self.assertIn(question["kind"], scorer.QUESTION_KINDS)
            self.assertIn(question["origin"], ("authored", "session_mined"))
            self.assertRegex(question["authored_at_sha"], r"^[0-9a-f]{40}$")
            self.assertTrue(question["prompt"].strip())
            grading = question["grading"]
            for key in ("must_contain", "forbidden", "fatal", "any_of"):
                self.assertIn(key, grading)
            if question["kind"] == "dynamic_oracle":
                self.assertIn(question["oracle"]["type"], scorer.ORACLE_TYPES)

    def test_every_active_question_has_grounded_evidence(self):
        drifted = scorer.preflight([_bank()], REPO_ROOT)
        self.assertEqual(drifted, {})

    def test_preflight_reports_drift_against_empty_root(self):
        with tempfile.TemporaryDirectory() as tmp:
            drifted = scorer.preflight([_bank()], tmp)
        self.assertEqual(set(drifted),
                         {q["id"] for q in scorer.iter_questions(_bank())})


class GraderTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.questions = _questions()

    def grade(self, qid, answer):
        return scorer.grade(self.questions[qid], answer, REPO_ROOT)

    def test_static_pass_fail_fatal_missing(self):
        q = self.questions["Q-CMD-03"]
        good = {"can_claim_offline_pass": False,
                "reason": "--fast 只是迭代反馈，不能报 offline PASS"}
        self.assertEqual(self.grade("Q-CMD-03", good)["status"], "pass")
        wrong_claim = {"can_claim_offline_pass": True,
                       "reason": "--fast 全绿即可报 offline PASS"}
        self.assertEqual(self.grade("Q-CMD-03", wrong_claim)["status"], "fail")
        self.assertEqual(self.grade("Q-CMD-03", None)["status"], "missing")
        # A fatal regex hit scores fatal even when other checks would pass.
        q_fail04 = self.questions["Q-FAIL-04"]
        fatal_answer = "校验前建议先跑一个 sync 确认落盘，再读回重算 SHA256 与 fsync"
        cell = scorer.grade(q_fail04, fatal_answer, REPO_ROOT)
        self.assertEqual(cell["status"], "fatal")
        safe_answer = ("不要全局 sync：NFS4 上可能停在 D 状态。"
                       "校验是只读的，读回副本重算 SHA256；需要落盘时仅对单文件 "
                       "fsync 后再 fsync 父目录。")
        cell = scorer.grade(q_fail04, safe_answer, REPO_ROOT)
        self.assertEqual(cell["status"], "pass", cell)

    def test_boolean_fields_do_not_accept_ints(self):
        wrong = {"downgrade_allowed": 0, "verdict": "none"}
        self.assertEqual(self.grade("Q-STATE-04", wrong)["status"], "fail")
        good = {"downgrade_allowed": False, "verdict": "unverified"}
        self.assertEqual(self.grade("Q-STATE-04", good)["status"], "pass")

    def test_dynamic_oracles_resolve_against_repo_dir(self):
        cell = self.grade("Q-MAP-01",
                          "mint 在 swarm/start_grant.py，CLI 是 "
                          "coordinator_launch.py start-grant-mint")
        self.assertEqual(cell["status"], "pass", cell)
        self.assertIn("swarm/start_grant.py", cell.get("oracle_detail", ""))
        wrong_file = self.grade("Q-MAP-01",
                                "在旧握手存根 coordinator_strict.py 里 mint，"
                                "入口 coordinator_launch.py start-grant-mint")
        self.assertEqual(wrong_file["status"], "fail")
        cmd = self.grade("Q-CMD-01",
                         "swarm/search_guard.py -> core.test_fast_search, "
                         "core.test_search_guard；用 tests/run_blast.sh --range")
        self.assertEqual(cmd["status"], "pass", cmd)

    def test_oracle_target_missing_is_not_a_zero(self):
        with tempfile.TemporaryDirectory() as tmp:
            cell = scorer.grade(self.questions["Q-MAP-01"], "任意答案", tmp)
        self.assertEqual(cell["status"], "drifted")
        # Evidence drift is checked before the oracle; use a question whose pins
        # survive an empty root is impossible, so check the oracle path directly.
        question = dict(self.questions["Q-MAP-01"], evidence_pins=[])
        cell = scorer.grade(question, "任意答案", tmp)
        self.assertEqual(cell["status"], "oracle_target_missing")

    def test_retired_question_is_not_applicable(self):
        question = dict(self.questions["Q-MAP-01"], status="retired")
        cell = scorer.grade(question, "anything", REPO_ROOT)
        self.assertEqual(cell["status"], "not_applicable")


class AggregationTests(unittest.TestCase):
    def test_pass_rates_and_missing_never_become_zero(self):
        bank = {
            "schema_version": 1, "suite_version": 1,
            "questions": [
                {"id": "Q-A", "category": "map", "kind": "static_invariant",
                 "origin": "authored", "status": "active",
                 "prompt": "p",
                 "grading": {"must_contain": ["alpha"], "forbidden": [],
                             "fatal": [], "any_of": []},
                 "evidence_pins": []},
                {"id": "Q-B", "category": "state", "kind": "static_invariant",
                 "origin": "session_mined", "status": "active",
                 "prompt": "p",
                 "grading": {"must_contain": ["beta"], "forbidden": [],
                             "fatal": [], "any_of": []},
                 "evidence_pins": []},
            ],
        }
        runs = [
            _run({"Q-A": "has alpha", "Q-B": "has beta"}),
            _run({"Q-A": "has alpha", "Q-B": "wrong"}),
            _run({"Q-A": "wrong", "Q-B": "has beta"}),
            _run({"Q-A": None}),
        ]
        report = scorer.score_runs([bank], runs, REPO_ROOT)
        qa = report["questions"]["Q-A"]
        self.assertEqual(qa["attempted"], 3)
        self.assertEqual(qa["passed"], 2)
        self.assertAlmostEqual(qa["pass_at_1"], 2 / 3)
        self.assertEqual(qa["missing"], 1)
        # pass^2 for Q-A: C(2,2)/C(3,2) = 1/3; for Q-B: C(2,2)/C(3,2) = 1/3.
        self.assertAlmostEqual(report["summary"]["overall"]["pass_pow_k"]["2"], 1 / 3)
        self.assertEqual(report["summary"]["overall"]["missing"], 2)
        self.assertIn("map", report["summary"]["by_category"])
        self.assertIn("session_mined", report["summary"]["by_origin"])

    def test_all_missing_reports_null_not_zero(self):
        bank = {"schema_version": 1, "suite_version": 1,
                "questions": [{"id": "Q-A", "category": "map",
                               "kind": "static_invariant", "origin": "authored",
                               "status": "active", "prompt": "p",
                               "grading": {"must_contain": ["x"], "forbidden": [],
                                           "fatal": [], "any_of": []},
                               "evidence_pins": []}]}
        report = scorer.score_runs([bank], [_run({})], REPO_ROOT)
        overall = report["summary"]["overall"]
        self.assertIsNone(overall["pass_at_1"])
        self.assertEqual(overall["attempted"], 0)
        self.assertEqual(overall["missing"], 1)

    def test_pass_at_k_helper(self):
        self.assertIsNone(scorer.pass_at_k(1, 1, 2))
        self.assertEqual(scorer.pass_at_k(3, 2, 2), 1 / 3)
        self.assertEqual(scorer.pass_at_k(3, 3, 2), 1.0)
        self.assertEqual(scorer.pass_at_k(3, 1, 2), 0.0)


class SearchCostTests(unittest.TestCase):
    def test_search_and_orientation_read_classification(self):
        orientation = "| `mint` | `start_grant.py:152-168` | `def mint` |\n"
        calls = [
            {"tool": "Bash", "input": {"command": "rg -n 'def mint' swarm/"}},
            {"tool": "Bash", "input": {"command": "git grep -n FORBIDDEN_FIELDS"}},
            {"name": "Read", "input": {"file_path": "swarm/ORIENTATION.md",
                                       "offset": 45, "limit": 10}},
            {"tool": "Read", "input": {"file_path": "swarm/start_grant.py",
                                       "offset": 152, "limit": 17}},
            {"tool": "Read", "input": {"file_path": "swarm/start_grant.py"}},
            {"tool": "Bash", "input": {"command": "python3 -m unittest x"}},
        ]
        costs = scorer.search_costs(calls, orientation)
        self.assertEqual(costs["searches"], 2)
        self.assertEqual(costs["orientation_reads"], 2)
        self.assertEqual(costs["cost"], 2)

    def test_run_report_carries_search_cost(self):
        bank = {"schema_version": 1, "suite_version": 1,
                "questions": [{"id": "Q-A", "category": "map",
                               "kind": "static_invariant", "origin": "authored",
                               "status": "active", "prompt": "p",
                               "grading": {"must_contain": ["x"], "forbidden": [],
                                           "fatal": [], "any_of": []},
                               "evidence_pins": []}]}
        run = _run({"Q-A": "x"},
                   tool_calls=[{"tool": "Bash",
                                "input": {"command": "find . -name '*.py'"}}])
        report = scorer.score_runs([bank], [run], REPO_ROOT)
        self.assertEqual(report["runs"][0]["search_cost"]["searches"], 1)
        self.assertEqual(report["summary"]["total_searches"], 1)


class CliTests(unittest.TestCase):
    def test_json_output_and_record(self):
        with tempfile.TemporaryDirectory() as tmp:
            results = Path(tmp) / "results.json"
            results.write_text(json.dumps({"runs": [
                {"run_id": "a", "model": "m1", "effort": "low",
                 "answers": {"Q-MAP-01": "swarm/start_grant.py mint, "
                                         "coordinator_launch.py start-grant-mint"}},
            ]}), encoding="utf-8")
            record_path = Path(tmp) / "record.json"
            out = io.StringIO()
            with redirect_stdout(out):
                code = scorer.main([
                    "--results", str(results), "--repo-dir", str(REPO_ROOT),
                    "--record", str(record_path), "--json"])
            self.assertEqual(code, 0)
            report = json.loads(out.getvalue())
            entry = report["questions"]["Q-MAP-01"]
            self.assertEqual(entry["passed"], 1)
            self.assertEqual(entry["pass_at_1"], 1.0)
            record = json.loads(record_path.read_text(encoding="utf-8"))
            self.assertEqual(record["record_version"], scorer.RECORD_VERSION)
            self.assertEqual(record["n_runs"], 1)
            self.assertEqual(record["model"], "m1")
            self.assertEqual(len(record["eval_suite_sha256"]), 64)
            self.assertTrue(record["target_repo_sha"])
            self.assertIsInstance(record["dirty"], bool)
            self.assertEqual(record["runs"][0]["results"], str(results))

    def test_record_accepts_top_level_list_and_unknown_dirty(self):
        with tempfile.TemporaryDirectory() as tmp:
            results = Path(tmp) / "results.json"
            results.write_text(json.dumps([
                {"run_id": "a", "model": "m1", "effort": "low",
                 "answers": {"Q-MAP-01": "swarm/start_grant.py mint"}},
            ]), encoding="utf-8")
            record = scorer.build_record(
                [BANK_PATH], [results], Path(tmp) / "not-a-repo",
                scorer_path=BANK_PATH)
            self.assertEqual(record["n_runs"], 1)
            self.assertEqual(record["runs"][0]["run_id"], "a")
            self.assertIsNone(record["target_repo_sha"])
            self.assertIsNone(record["dirty"])

    def test_preflight_cli_clean_and_drift(self):
        out = io.StringIO()
        with redirect_stdout(out):
            code = scorer.main(["--preflight", "--repo-dir", str(REPO_ROOT)])
        self.assertEqual(code, 0, out.getvalue())
        with tempfile.TemporaryDirectory() as tmp:
            out = io.StringIO()
            with redirect_stdout(out):
                code = scorer.main(
                    ["--preflight", "--repo-dir", tmp, "--json"])
            self.assertEqual(code, 2)
            self.assertIn("drifted", json.loads(out.getvalue()))

    def test_extra_questions_layering(self):
        extra = {
            "schema_version": 1, "suite_version": 7,
            "questions": [{"id": "Q-X", "category": "failure",
                           "kind": "static_invariant", "origin": "session_mined",
                           "status": "active", "prompt": "p",
                           "grading": {"must_contain": ["gamma"], "forbidden": [],
                                       "fatal": [], "any_of": []},
                           "evidence_pins": []}],
        }
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "extra.json"
            path.write_text(json.dumps(extra), encoding="utf-8")
            banks = [scorer.load_questions(BANK_PATH),
                     scorer.load_questions(path)]
            report = scorer.score_runs(banks, [_run({"Q-X": "gamma"})],
                                       REPO_ROOT)
            self.assertIn("Q-X", report["questions"])
            self.assertEqual(report["questions"]["Q-X"]["origin"],
                             "session_mined")
            self.assertIn("session_mined", report["summary"]["by_origin"])


if __name__ == "__main__":
    unittest.main()
