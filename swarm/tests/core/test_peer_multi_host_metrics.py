"""peer_bench.multi_host_metrics: producers, Pareto frontier, no double count."""

import json
import tempfile
import unittest
from pathlib import Path

from peer_bench import multi_host_metrics
from peer_swarm.errors import Refusal

from core.test_peer_bench_replay import ReplayFixture


def _write(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    if isinstance(value, str):
        path.write_text(value)
    else:
        path.write_text(json.dumps(value))
    return path


def _generations(node_id, rows, trial_id="trial-mh"):
    return {"schemaVersion": 1, "kind": "peer_trial_generations",
            "trialId": trial_id, "planSha256": "a" * 64,
            "observedAt": "2026-12-29T00:00:00+00:00",
            "generations": rows, "mergeOutcomes": {}, "gaps": []}


class MultiHostMetricsTest(unittest.TestCase):
    def test_sections_and_no_double_count(self):
        with tempfile.TemporaryDirectory() as root:
            root = Path(root)
            _write(root / "nodes" / "node-01" / "generations.v1.json",
                   _generations("node-01", [{
                       "slotId": "s1", "memberId": "m1", "generation": 1,
                       "dispatchId": "d1", "usage": {
                           "captured": True, "coverage": "exact",
                           "tokens": 100}}]))
            _write(root / "nodes" / "node-02" / "generations.v1.json",
                   _generations("node-02", [{
                       "slotId": "s2", "memberId": "m2", "generation": 1,
                       "dispatchId": "d2", "usage": {
                           "captured": False, "coverage": "unknown",
                           "tokens": None}}]))
            _write(root / "integrator.jsonl", "\n".join([
                json.dumps({"type": "merge_ok", "observedAt":
                            "2026-12-29T10:00:00+00:00",
                            "newMainSha": "a" * 40, "batchTipSha": "b" * 40,
                            "batchSize": 2, "verifyDurationMs": 100,
                            "cumulativeUsageSnapshot": {"tokens": 999,
                                                        "coverage": "partial"}}),
                json.dumps({"type": "merge_ok", "observedAt":
                            "2026-12-29T11:00:00+00:00",
                            "newMainSha": "c" * 40, "batchTipSha": "b" * 40,
                            "batchSize": 2, "verifyDurationMs": 200,
                            "cumulativeUsageSnapshot": {"tokens": 1000,
                                                        "coverage": "partial"}}),
                json.dumps({"type": "merge_conflict", "observedAt":
                            "2026-12-29T11:30:00+00:00"}),
                json.dumps({"type": "rejected_scope_violation", "observedAt":
                            "2026-12-29T11:45:00+00:00"}),
                json.dumps({"type": "merge_fail", "observedAt":
                            "2026-12-29T12:00:00+00:00",
                            "verifyDurationMs": 300}),
            ]) + "\n")
            _write(root / "proxy-metering.jsonl", "\n".join([
                json.dumps({"usageId": "u1", "tokens": 100,
                            "coverage": "exact", "nodeId": "node-01",
                            "slotId": "s1", "generation": 1,
                            "dispatchId": "d1"}),
                json.dumps({"usageId": "u1", "tokens": 100,
                            "coverage": "exact", "nodeId": "node-01"}),
                json.dumps({"usageId": "u2", "tokens": None,
                            "coverage": "unknown", "nodeId": "node-02"}),
            ]) + "\n")
            _write(root / "metrics-input.json", {
                "schemaVersion": 1, "kind": "peer_multi_host_metrics_input",
                "trialId": "trial-mh", "stage": "stage0_single_host_stub",
                "window": {"startedAt": "2026-12-29T10:00:00+00:00",
                           "finishedAt": "2026-12-29T12:00:00+00:00"},
                "generationsFiles": [
                    {"nodeId": "node-01",
                     "path": "nodes/node-01/generations.v1.json"},
                    {"nodeId": "node-02",
                     "path": "nodes/node-02/generations.v1.json"}],
                "integratorJsonl": "integrator.jsonl",
                "board": {"posts": [
                    {"postId": "post_1", "seq": 1, "author": "node-01/slot-1#1",
                     "title": "ok", "tags": ["fact"],
                     "body": "anchor=a\n\nbody", "createdAt":
                     "2026-12-29T10:00:00+00:00"},
                    {"postId": "post_2", "seq": 2, "author": "node-02/slot-1#1",
                     "title": "bad", "tags": ["patch_summary"],
                     "body": "branch=x\n\nmissing evidence", "createdAt":
                     "2026-12-29T10:05:00+00:00"}],
                    "snapshotRequests": [
                        {"status": 200, "cacheHit": True,
                         "latencyMs": 10},
                        {"status": 200, "cacheHit": False,
                         "latencyMs": 30},
                        {"status": 503, "cacheHit": False,
                         "latencyMs": 5}]},
                "proxyMeteringJsonl": "proxy-metering.jsonl"})
            report = multi_host_metrics.report_from_input(
                root / "metrics-input.json")
            merge = report["mergeTrain"]
            self.assertEqual(merge["mergesPerHour"], 1.0)
            self.assertEqual(merge["batch"]["successfulBatches"], 1)
            self.assertEqual(merge["batch"]["successRate"], 0.5)
            self.assertEqual(merge["rates"]["conflictRate"], 0.2)
            self.assertEqual(merge["rates"]["scopeRejectionRate"], 0.2)
            self.assertEqual(merge["bisectionTimeProxy"]["verifyDurationMsTotal"],
                             300.0)
            self.assertIn("actual_bisection_time_unknown",
                          merge["bisectionTimeProxy"]["basis"])
            self.assertEqual(report["board"]["posts"]["noiseRatio"], 0.5)
            self.assertEqual(report["board"]["snapshot"]["successRate"],
                             round(2 / 3, 6))
            self.assertEqual(report["board"]["snapshot"]["cacheHitRate"],
                             round(1 / 3, 6))
            self.assertEqual(report["board"]["snapshot"]["latencyMsP95"], 30)
            cost = report["tokenCost"]
            self.assertEqual(cost["selected"], "proxyMetering")
            self.assertEqual(cost["combined"]["tokens"], 100)
            self.assertEqual(cost["combined"]["coverage"], "partial")
            self.assertEqual(cost["generations"]["tokens"], 100)
            self.assertEqual(cost["generations"]["uncaptured"], 1)
            self.assertEqual(
                cost["integratorCumulativeUsageSnapshotIsCheckpointNotAdditive"],
                True)
            self.assertEqual(merge["latestCumulativeUsageSnapshot"]["tokens"],
                             1000)

    def test_actual_replay_report_frontier(self):
        with tempfile.TemporaryDirectory() as root:
            root = Path(root)
            fx = ReplayFixture(root)
            _write(root / "metrics-input.json", {
                "schemaVersion": 1, "kind": "peer_multi_host_metrics_input",
                "trialId": "trial-mh",
                "replayReports": [{"series": "A1", "path":
                                   str(fx.out / "replay-report.json"),
                                   "integratorJsonl": "integrator.jsonl"}]})
            report = multi_host_metrics.report_from_input(
                root / "metrics-input.json")
            series = report["replay"]["series"][0]
            points = {point["index"]: point for point in
                      series["pointsDetail"]}
            self.assertEqual(series["elapsedOriginBasis"],
                             "series_min_observedAt")
            self.assertIsNone(points[0]["costTokens"])
            self.assertFalse(points[0]["costKnown"])
            self.assertTrue(points[6]["dominated_costTokens"])
            self.assertTrue(points[6]["dominated_elapsedSeconds"])
            self.assertFalse(points[1]["dominated_costTokens"])
            self.assertFalse(points[2]["dominated_costTokens"])
            cost_frontier = {(p["index"], p["costTokens"])
                             for p in series["frontier"]["costMeasured"]}
            self.assertIn((1, 1000), cost_frontier)
            self.assertIn((2, 2500), cost_frontier)
            self.assertNotIn((6, 8000), cost_frontier)

    def test_partial_cost_stays_distinct_from_exact_frontier(self):
        document = {"schemaVersion": 1, "kind": "peer-bench-replay", "arm": "B",
                    "points": [
                        {"index": 0, "observedAt": "2026-01-01T00:00:00+00:00",
                         "newMainSha": "a" * 40, "score": 0.5,
                         "tokens": 100, "coverage": "exact", "outcome": "ok"},
                        {"index": 1, "observedAt": "2026-01-01T00:10:00+00:00",
                         "newMainSha": "b" * 40, "score": 0.6,
                         "tokens": 200, "coverage": "partial", "outcome": "ok"},
                        {"index": 2, "observedAt": "2026-01-01T00:05:00+00:00",
                         "newMainSha": "c" * 40, "score": 0.55,
                         "tokens": 150, "coverage": "exact", "outcome": "ok"}]}
        report = multi_host_metrics.aggregate_metrics(
            trial_id="trial", replay=[{"series": "B", "document": document}])
        series = report["replay"]["series"][0]
        exact_costs = {point["exactCostTokens"]
                       for point in series["frontier"]["costExact"]}
        self.assertEqual(exact_costs, {100, 150})
        measured_costs = {point["costTokens"]
                          for point in series["frontier"]["costMeasured"]}
        self.assertEqual(measured_costs, {100, 150, 200})

    def test_input_validation_is_fail_closed(self):
        with tempfile.TemporaryDirectory() as root:
            bad = Path(root) / "bad.json"
            _write(bad, {"schemaVersion": 1, "kind": "wrong"})
            with self.assertRaises(Refusal):
                multi_host_metrics.load_metrics_input(bad)

    def test_proxy_incomplete_coverage_downgrades_exact(self):
        report = multi_host_metrics.aggregate_metrics(
            trial_id="trial", proxy_records=[
                {"usageId": "u1", "tokens": 10, "coverage": "exact"},
                {"usageId": "u1", "tokens": 20, "coverage": "exact"},
                {"tokens": 5, "coverage": "exact"}],
            proxy_malformed=1)
        cost = report["tokenCost"]
        self.assertEqual(cost["selected"], "proxyMetering")
        self.assertEqual(cost["combined"]["coverage"], "partial")
        self.assertEqual(cost["combined"]["coverageDowngradedFrom"], "exact")
        self.assertEqual(cost["proxyMetering"]["conflictingUsageIds"], 1)
        self.assertEqual(cost["proxyMetering"]["missingUsageId"], 1)

    def test_generations_duplicate_node_and_mixed_trial_refused(self):
        with tempfile.TemporaryDirectory() as root:
            root = Path(root)
            g1 = _write(root / "g1.json", _generations("node-01", []))
            g2 = _write(root / "g2.json", _generations("node-01", []))
            _write(root / "dup.json", {
                "schemaVersion": 1, "kind": "peer_multi_host_metrics_input",
                "trialId": "trial-mh",
                "generationsFiles": [
                    {"nodeId": "node-01", "path": "g1.json"},
                    {"nodeId": "node-01", "path": "g2.json"}]})
            with self.assertRaises(Refusal) as raised:
                multi_host_metrics.report_from_input(root / "dup.json")
            self.assertEqual(raised.exception.details.get("reason"),
                             "duplicate_node")
            mixed = _write(root / "mixed-gen.json",
                           _generations("node-01", [], trial_id="other-trial"))
            _write(root / "mixed.json", {
                "schemaVersion": 1, "kind": "peer_multi_host_metrics_input",
                "trialId": "trial-mh",
                "generationsFiles": [
                    {"nodeId": "node-01", "path": "mixed-gen.json"}]})
            with self.assertRaises(Refusal) as raised:
                multi_host_metrics.report_from_input(root / "mixed.json")
            self.assertEqual(raised.exception.details.get("reason"),
                             "mixed_trial")

    def test_replay_journal_binding_refuses_mismatch(self):
        with tempfile.TemporaryDirectory() as root:
            root = Path(root)
            sha = "a" * 40
            _write(root / "integrator.jsonl", json.dumps({
                "type": "merge_ok",
                "observedAt": "2026-12-29T10:00:00+00:00",
                "newMainSha": sha,
                "cumulativeUsageSnapshot": {"tokens": 100,
                                            "coverage": "exact"}}) + "\n")
            replay_doc = {"schemaVersion": 1, "kind": "peer-bench-replay",
                          "arm": "B", "points": [{
                              "index": 0,
                              "observedAt": "2026-12-29T10:00:00+00:00",
                              "newMainSha": sha, "tokens": 100,
                              "coverage": "exact", "score": 1.0,
                              "outcome": "ok"}]}
            _write(root / "replay.json", replay_doc)
            _write(root / "input.json", {
                "schemaVersion": 1, "kind": "peer_multi_host_metrics_input",
                "trialId": "trial-mh", "integratorJsonl": "integrator.jsonl",
                "replayReports": [{"series": "B", "path": "replay.json"}]})
            report = multi_host_metrics.report_from_input(root / "input.json")
            self.assertEqual(report["kind"], "peer_multi_host_metrics_report")
            replay_doc["points"][0]["newMainSha"] = "b" * 40
            _write(root / "replay.json", replay_doc)
            with self.assertRaises(Refusal) as raised:
                multi_host_metrics.report_from_input(root / "input.json")
            self.assertEqual(raised.exception.details.get("reason"),
                             "replay_journal_mismatch")

    def test_replay_per_arm_journals_swapped_shared_empty(self):
        with tempfile.TemporaryDirectory() as root:
            root = Path(root)
            sha_a, sha_b = "a" * 40, "b" * 40
            _write(root / "journal-a.jsonl", json.dumps({
                "type": "merge_ok",
                "observedAt": "2026-12-29T10:00:00+00:00",
                "newMainSha": sha_a,
                "cumulativeUsageSnapshot": {"tokens": 100,
                                            "coverage": "exact"}}) + "\n")
            _write(root / "journal-b.jsonl", json.dumps({
                "type": "merge_ok",
                "observedAt": "2026-12-29T11:00:00+00:00",
                "newMainSha": sha_b,
                "cumulativeUsageSnapshot": {"tokens": 200,
                                            "coverage": "partial"}}) + "\n")
            _write(root / "empty.jsonl", "")
            def replay_doc(sha, observed, tokens, coverage):
                return {"schemaVersion": 1, "kind": "peer-bench-replay",
                        "arm": "B", "points": [{
                            "index": 0, "observedAt": observed,
                            "newMainSha": sha, "tokens": tokens,
                            "coverage": coverage, "score": 1.0,
                            "outcome": "ok"}]}
            _write(root / "replay-a.json",
                   replay_doc(sha_a, "2026-12-29T10:00:00+00:00", 100, "exact"))
            _write(root / "replay-b.json",
                   replay_doc(sha_b, "2026-12-29T11:00:00+00:00", 200,
                              "partial"))
            _write(root / "input.json", {
                "schemaVersion": 1, "kind": "peer_multi_host_metrics_input",
                "trialId": "trial-mh",
                "replayReports": [
                    {"series": "A", "path": "replay-a.json",
                     "integratorJsonl": "journal-a.jsonl"},
                    {"series": "B", "path": "replay-b.json",
                     "integratorJsonl": "journal-b.jsonl"}]})
            report = multi_host_metrics.report_from_input(root / "input.json")
            self.assertEqual(len(report["replay"]["series"]), 2)
            # Swapped journals must refuse.
            swapped = json.loads((root / "input.json").read_text())
            swapped["replayReports"][0]["integratorJsonl"] = "journal-b.jsonl"
            swapped["replayReports"][1]["integratorJsonl"] = "journal-a.jsonl"
            _write(root / "swapped.json", swapped)
            with self.assertRaises(Refusal) as raised:
                multi_host_metrics.report_from_input(root / "swapped.json")
            self.assertEqual(raised.exception.details.get("reason"),
                             "replay_journal_mismatch")
            # A shared journal across arms must refuse.
            shared = json.loads((root / "input.json").read_text())
            shared["replayReports"][1]["integratorJsonl"] = "journal-a.jsonl"
            _write(root / "shared.json", shared)
            with self.assertRaises(Refusal) as raised:
                multi_host_metrics.report_from_input(root / "shared.json")
            self.assertEqual(raised.exception.details.get("reason"),
                             "replay_journals_shared")
            # A path alias to the same file must also refuse.
            (root / "sub").mkdir()
            alias = json.loads((root / "input.json").read_text())
            alias["replayReports"][1]["integratorJsonl"] = \
                "sub/../journal-a.jsonl"
            _write(root / "alias.json", alias)
            with self.assertRaises(Refusal) as raised:
                multi_host_metrics.report_from_input(root / "alias.json")
            self.assertEqual(raised.exception.details.get("reason"),
                             "replay_journals_shared")
            # An empty supplied journal still binds: points mismatch.
            empty_input = json.loads((root / "input.json").read_text())
            empty_input["replayReports"] = [
                {"series": "A", "path": "replay-a.json",
                 "integratorJsonl": "empty.jsonl"}]
            _write(root / "empty-input.json", empty_input)
            with self.assertRaises(Refusal) as raised:
                multi_host_metrics.report_from_input(root / "empty-input.json")
            self.assertEqual(raised.exception.details.get("reason"),
                             "replay_journal_mismatch")
            # Baseline-only replay against an empty journal is consistent.
            baseline_doc = {"schemaVersion": 1, "kind": "peer-bench-replay",
                            "arm": "B", "points": [{
                                "index": 0, "observedAt":
                                "2026-12-29T09:00:00+00:00",
                                "newMainSha": "c" * 40, "baseline": True,
                                "tokens": None, "coverage": "unknown",
                                "score": 0.5, "outcome": "ok"}]}
            _write(root / "baseline-replay.json", baseline_doc)
            baseline_input = json.loads((root / "input.json").read_text())
            baseline_input["replayReports"] = [
                {"series": "base", "path": "baseline-replay.json",
                 "integratorJsonl": "empty.jsonl"}]
            _write(root / "baseline-input.json", baseline_input)
            report = multi_host_metrics.report_from_input(
                root / "baseline-input.json")
            self.assertEqual(report["kind"],
                             "peer_multi_host_metrics_report")
            # A single non-baseline replay with no journal at all refuses.
            no_journal = json.loads((root / "input.json").read_text())
            no_journal["replayReports"] = [
                {"series": "A", "path": "replay-a.json"}]
            _write(root / "no-journal.json", no_journal)
            with self.assertRaises(Refusal) as raised:
                multi_host_metrics.report_from_input(root / "no-journal.json")
            self.assertEqual(raised.exception.details.get("reason"),
                             "replay_journal_missing")

    def test_report_identity_bound_to_config(self):
        with tempfile.TemporaryDirectory() as root:
            inp = Path(root) / "input.json"
            _write(inp, {"schemaVersion": 1,
                         "kind": "peer_multi_host_metrics_input",
                         "trialId": "trial-mh",
                         "stage": "stage0_single_host_stub"})
            with self.assertRaises(Refusal) as raised:
                multi_host_metrics.report_from_input(
                    inp, expected_trial_id="other-trial")
            self.assertEqual(raised.exception.details.get("reason"),
                             "config_trial_mismatch")
            with self.assertRaises(Refusal) as raised:
                multi_host_metrics.report_from_input(
                    inp, expected_stage="stage3_sixteen_host_512")
            self.assertEqual(raised.exception.details.get("reason"),
                             "config_stage_mismatch")

    def test_manifest_requires_report_entry_and_identity(self):
        with tempfile.TemporaryDirectory() as root:
            out = Path(root) / "report"
            out.mkdir()
            _write(out / "manifest.json", {
                "schemaVersion": 1,
                "kind": "peer_multi_host_metrics_evidence", "files": []})
            result = multi_host_metrics.verify_report_archive(out)
            self.assertFalse(result["ok"])
            self.assertIn("report_entry_missing",
                          {m.get("reason") for m in result["mismatches"]})
            _write(out / "manifest.json", {
                "schemaVersion": 1, "kind": "wrong", "files": []})
            with self.assertRaises(Refusal):
                multi_host_metrics.verify_report_archive(out)


if __name__ == "__main__":
    unittest.main()
