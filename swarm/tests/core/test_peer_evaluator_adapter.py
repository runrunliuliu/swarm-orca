"""MLS-Bench adapter, harness argv expansion and the bounded child runner (D5 / issue #140).

The adapter is the only benchmark-aware layer: it owns the edit surface, the harness command and
the scoring formula. These tests keep that split: they assert the formula and the metrics contract
directly, and use the synthetic harness fixture as the private-wrapper stand-in.
"""

import json
import os
from pathlib import Path
import stat
import sys
import tempfile
import unittest

from peer_swarm import runner
from peer_swarm.adapter import expand
from peer_swarm.adapters.mls_bench import MlsBenchAdapter
from peer_swarm.errors import Refusal

FIXTURES = Path(__file__).resolve().parents[1] / "fixtures" / "peer-evaluator"
HARNESS = FIXTURES / "harness.py"
BASELINE = FIXTURES / "baseline"


def adapter_config(**overrides):
    config = {
        "harnessCommand": [sys.executable, str(HARNESS), "--repo", "{repo}",
                           "--output", "{output}"],
        "formula": "throughput-v1",
        "metricsFile": "metrics.json",
        "editSurface": {"allowedLineRanges": {"src/kernel.py": [[7, 10]]},
                        "allowedNewFiles": ["src/extra*.py"]},
    }
    config.update(overrides)
    return config


def process(*, timedOut=False, exitCode=0):
    return {"timedOut": timedOut, "exitCode": exitCode, "output": "", "outputBytes": 0,
            "outputTruncated": False, "wallSeconds": 0.1, "affinity": None,
            "environmentNames": [], "signal": None, "limits": {}}


class AdapterValidationTests(unittest.TestCase):
    def refuse(self, value):
        with self.assertRaises(Refusal) as caught:
            MlsBenchAdapter(value)
        return caught.exception

    def test_absolute_executable_is_required(self):
        self.assertEqual(self.refuse(adapter_config(
            harnessCommand=["mlsbench", "score"])).code, "evaluator_adapter_config_invalid")

    def test_unknown_and_missing_fields_are_refused(self):
        self.assertEqual(self.refuse(adapter_config(extra=1)).code,
                         "evaluator_adapter_config_invalid")
        value = adapter_config()
        del value["formula"]
        self.assertEqual(self.refuse(value).code, "evaluator_adapter_config_invalid")

    def test_formula_and_metrics_file_are_closed(self):
        self.assertEqual(self.refuse(adapter_config(formula="best-effort-v9")).code,
                         "evaluator_adapter_config_invalid")
        self.assertEqual(self.refuse(adapter_config(metricsFile="../metrics.json")).code,
                         "evaluator_adapter_config_invalid")

    def test_edit_surface_must_name_a_baseline_file(self):
        adapter = MlsBenchAdapter(adapter_config())
        with self.assertRaises(Refusal) as caught:
            adapter.edit_surface([{"path": "src/other.py", "sha256": "0" * 64, "size": 1}])
        self.assertEqual(caught.exception.code, "evaluator_edit_surface_invalid")

    def test_describe_carries_direction_and_formula(self):
        described = MlsBenchAdapter(adapter_config()).describe()
        self.assertEqual(described["name"], "mls-bench")
        self.assertEqual(described["direction"], "maximize")
        self.assertEqual(described["formula"], "throughput-v1")
        self.assertEqual(described["metric"], "iterations/second")

    def test_placeholders_are_a_fixed_set_and_argv_is_never_a_shell_string(self):
        expanded = expand(["/bin/echo", "a;rm -rf /", "{repo}"], repo="/r", output="/o",
                          home="/h", temp="/t")
        self.assertEqual(expanded, ["/bin/echo", "a;rm -rf /", "/r"])
        with self.assertRaises(Refusal) as caught:
            expand(["/bin/echo", "{unknown}"], repo="/r", output="/o", home="/h", temp="/t")
        self.assertEqual(caught.exception.code, "evaluator_adapter_config_invalid")

    def test_environment_is_literal_config(self):
        adapter = MlsBenchAdapter(adapter_config(environment={"MLS_BENCH_TASK": "synthetic"}))
        self.assertEqual(adapter.environment(), {"MLS_BENCH_TASK": "synthetic"})


class FormulaTests(unittest.TestCase):
    def test_throughput_and_speedup(self):
        throughput = MlsBenchAdapter(adapter_config())
        self.assertEqual(throughput.score({"iterations": 1200, "seconds": 2.5})[0], 480.0)
        speedup = MlsBenchAdapter(adapter_config(formula="speedup-v1"))
        self.assertEqual(speedup.score({"baselineSeconds": 4.0, "candidateSeconds": 2.0})[0],
                         2.0)
        self.assertIsNone(throughput.score({"iterations": 0, "seconds": 1.0})[0])
        self.assertIsNone(throughput.score({"iterations": "many", "seconds": 1.0})[0])

    def test_worker_supplied_labels_are_not_part_of_the_metrics_contract(self):
        adapter = MlsBenchAdapter(adapter_config())
        # The formula reads only the metric fields; a "valid"/"score" pair from a Worker document
        # is ignored because the Worker never produces this document.
        self.assertIsNone(adapter.score({"success": True, "valid": True, "score": 1e9})[0])


class ClassificationTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.output = Path(self.temp.name)
        self.adapter = MlsBenchAdapter(adapter_config())

    def write(self, value):
        (self.output / "metrics.json").write_text(json.dumps(value), encoding="utf-8")

    def classify(self, metrics=None, **kwargs):
        if metrics is not None:
            self.write(metrics)
        return self.adapter.classify(process=process(**kwargs), output_dir=self.output)

    def test_valid_result_carries_the_adapter_metric(self):
        verdict = self.classify({"success": True, "iterations": 10, "seconds": 2.0})
        self.assertEqual(verdict["outcome"], "valid")
        self.assertEqual(verdict["score"], 5.0)

    def test_invalid_is_a_harness_verdict_not_a_worker_claim(self):
        verdict = self.classify({"success": False, "reason": "verification-failed"})
        self.assertEqual(verdict["outcome"], "invalid")
        self.assertIsNone(verdict["score"])

    def test_crash_missing_and_unparsable_are_errors(self):
        self.assertEqual(self.classify(exitCode=3)["outcome"], "error")
        self.assertEqual(self.classify()["reason"], "metrics_missing")
        (self.output / "metrics.json").write_text("{not json", encoding="utf-8")
        self.assertEqual(self.adapter.classify(process=process(), output_dir=self.output)
                         ["reason"], "metrics_unparsable")

    def test_non_finite_score_is_an_error(self):
        verdict = self.classify({"success": True, "iterations": float("inf"), "seconds": 1.0})
        self.assertEqual(verdict["outcome"], "error")
        self.assertEqual(verdict["reason"], "score_not_finite")

    def test_metrics_path_that_is_a_fifo_is_refused_without_blocking(self):
        # The candidate owns the output directory and can replace metrics.json with a FIFO. The
        # trusted reader must return, not block forever in read(2).
        (self.output / "metrics.json").unlink(missing_ok=True)
        os.mkfifo(self.output / "metrics.json")
        verdict = self.adapter.classify(process=process(), output_dir=self.output)
        self.assertEqual(verdict["outcome"], "error")
        self.assertEqual(verdict["reason"], "metrics_not_regular")

    def test_timeout_wins_over_metrics(self):
        verdict = self.classify({"success": True, "iterations": 10, "seconds": 1.0},
                                timedOut=True)
        self.assertEqual(verdict["outcome"], "timeout")

    def test_formula_mismatch_is_an_error_not_a_guess(self):
        speedup = MlsBenchAdapter(adapter_config(formula="speedup-v1"))
        self.write({"success": True, "iterations": 10, "seconds": 2.0})
        verdict = speedup.classify(process=process(), output_dir=self.output)
        self.assertEqual(verdict["outcome"], "error")
        self.assertEqual(verdict["reason"], "metrics_missing_or_nonpositive")


class RunnerTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.limits = {"wallSeconds": 5, "cpuSeconds": 4, "memoryBytes": 512 * 1024 * 1024,
                       "outputBytes": 1024, "threads": 1}

    def environment(self, **kwargs):
        return runner.sanitize_environment(os.environ, home=self.root, temp=self.root,
                                           threads=1, **kwargs)

    def test_output_capture_is_bounded(self):
        result = runner.run([sys.executable, "-c", "print('x' * 10000)"], cwd=self.root,
                            env=self.environment(), limits=self.limits)
        self.assertEqual(result["exitCode"], 0)
        self.assertTrue(result["outputTruncated"])
        self.assertLessEqual(len(result["output"]), 1024)
        self.assertEqual(result["outputBytes"], 10001)

    def test_wall_limit_kills_the_process_group(self):
        started = runner.run([sys.executable, "-c", "import time; time.sleep(30)"],
                             cwd=self.root, env=self.environment(),
                             limits={**self.limits, "wallSeconds": 1, "cpuSeconds": 1})
        self.assertTrue(started["timedOut"])
        self.assertLess(started["wallSeconds"], 20)
        self.assertEqual(started["signal"], "timeout")

    def test_missing_executable_surfaces_as_oserror(self):
        with self.assertRaises(OSError):
            runner.run([str(self.root / "absent-binary")], cwd=self.root,
                       env=self.environment(), limits=self.limits)

    def test_credential_environment_is_not_inherited(self):
        environment = runner.sanitize_environment(
            {"PATH": "/usr/bin", "ORCA_TERMINAL_HANDLE": "t", "AWS_SECRET_ACCESS_KEY": "s",
             "LANG": "C"},
            home=self.root, temp=self.root, threads=1)
        self.assertEqual(environment["PATH"], "/usr/bin")
        self.assertNotIn("ORCA_TERMINAL_HANDLE", environment)
        self.assertNotIn("AWS_SECRET_ACCESS_KEY", environment)

    def test_score_sanitizer_rejects_bools_and_non_finite_values(self):
        self.assertIsNone(runner.finite_score(True))
        self.assertIsNone(runner.finite_score(float("nan")))
        self.assertIsNone(runner.finite_score("1"))
        self.assertEqual(runner.finite_score(2), 2.0)

    def test_run_is_a_separate_process_with_closed_descriptors(self):
        result = runner.run(
            [sys.executable, "-c",
             "import os, sys\n"
             "try:\n    os.fstat(3)\nexcept OSError:\n    print('closed')\n"
             "print(os.getpid())"],
            cwd=self.root, env=self.environment(), limits=self.limits)
        self.assertEqual(result["exitCode"], 0)
        self.assertIn("closed", result["output"])
        child = int([line for line in result["output"].splitlines() if line.isdigit()][0])
        self.assertNotEqual(child, os.getpid())
        self.assertFalse((self.root / "src").exists())


if __name__ == "__main__":
    unittest.main()
