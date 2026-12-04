"""The Runner's live observation projections (D7 / M5, design §3.5C).

These are display sources, so the assertions are about honesty rather than rendering: a fact the
Runner does not have stays `null`, a Worker's self-reported claim never becomes a score, the frozen
preselection wins over a re-derivation, and a projection that cannot be written is a recorded gap
instead of a failed trial.
"""

import json
import os
import subprocess
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path

from peer_swarm import overview
from peer_swarm.errors import Refusal

PLAN_SHA = "a" * 64


def plan(members=None, *, evaluator=None, direction="maximize"):
    return {
        "schemaVersion": 1,
        "trialId": "trial-m5",
        "task": {"prompt": "Optimise the kernel.", "promptSha256": "b" * 64},
        "runtime": {"cli": "orca", "agent": "trae", "model": "gpt-5.6-sol"},
        "baseline": {"repo": "/srv/scaffold", "baseSha": "c" * 40, "scaffoldSha": "d" * 40},
        "members": members or [
            {"memberId": "peer-1", "group": "g1", "order": 0,
             "grantRef": {"path": "/srv/g1.json", "sha256": "e" * 64}},
            {"memberId": "peer-2", "group": "g1", "order": 1,
             "grantRef": {"path": "/srv/g1.json", "sha256": "e" * 64}},
        ],
        "limits": {"maxWorkers": 2, "controllerLimit": 1, "launchSkewMs": 1,
                   "startupTimeoutMs": 1, "perWorkerDurationMs": 1,
                   "trialDeadlineAt": "2030-01-01T00:00:00+00:00", "stopGraceMs": 0,
                   "evaluatorDrainMs": 0},
        "budget": {"maxSubmissions": 4},
        "board": {"enabled": False},
        "evaluator": evaluator,
        "selection": {"direction": direction,
                      "tieBreak": ["earliestAccepted", "candidateSha256"]},
    }


def numstat_runner(table, status=()):
    """A `git` runner that answers `diff --numstat HEAD` and `status --porcelain=v1`."""
    calls = []

    def run(argv, cwd, timeout):
        calls.append((argv, cwd))
        if argv[1:] == ["diff", "--numstat", "HEAD"]:
            return 0, "".join(table)
        if argv[1:] == ["status", "--porcelain=v1"]:
            return 0, "".join(status)
        return 1, ""

    run.calls = calls
    return run


class DiffSummaryTest(unittest.TestCase):
    def test_counts_lines_binary_files_and_untracked_paths(self):
        runner = numstat_runner(["12\t3\tsrc/kernel.py\n", "-\t-\tassets/blob.bin\n"],
                                status=["?? notes.md\n", " M src/kernel.py\n"])
        summary = overview.diff_summary("/srv/work", runner=runner)
        self.assertEqual(summary["trackedFiles"], 2)
        self.assertEqual(summary["untrackedFiles"], 1)
        self.assertEqual(summary["filesChanged"], 3)
        self.assertEqual(summary["insertions"], 12)
        self.assertEqual(summary["deletions"], 3)
        self.assertEqual(summary["binaryFiles"], 1)
        # A binary file has no line counts; it is not reported as 0/0 changed lines.
        binary = [row for row in summary["files"] if row["path"] == "assets/blob.bin"][0]
        self.assertIsNone(binary["insertions"])
        self.assertEqual(summary["files"][0]["path"], "src/kernel.py")

    def test_sorts_by_change_size_and_truncates(self):
        table = ["%d\t0\tf%02d.py\n" % (index, index) for index in range(30)]
        summary = overview.diff_summary("/srv/work", runner=numstat_runner(table), limit=5)
        self.assertEqual(len(summary["files"]), 5)
        self.assertTrue(summary["truncated"])
        self.assertEqual(summary["files"][0]["path"], "f29.py")
        # The totals still describe every file, not only the displayed page.
        self.assertEqual(summary["trackedFiles"], 30)

    def test_a_failing_git_read_is_an_error_for_the_caller_to_record(self):
        with self.assertRaises(OSError):
            overview.diff_summary("/srv/work", runner=lambda argv, cwd, timeout: (128, ""))


class MemberRowsTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)

    def test_unknown_member_is_null_not_zero(self):
        document = overview.member_rows(
            plan=plan(), plan_sha256=PLAN_SHA, bindings={}, slots=[],
            slot_logs={}, diff_stat=lambda worktree: None, observed_at="2026-01-01T00:00:00Z")
        rows = document["members"]
        self.assertEqual(len(rows), 2)
        for row in rows:
            self.assertIsNone(row["runId"])
            self.assertIsNone(row["dispatchId"])
            self.assertIsNone(row["worktree"])
            self.assertIsNone(row["usage"])
            self.assertIsNone(row["diff"])
        self.assertEqual(document["schemaVersion"], 1)
        self.assertEqual(document["planSha256"], PLAN_SHA)

    def test_slot_log_supplies_run_dispatch_and_release_facts(self):
        slots = [{"slotId": "slot-00", "group": "g1", "members": ["peer-1", "peer-2"]}]
        log = [
            {"event": "run_created", "observedAt": "2026-01-01T00:00:01Z",
             "details": {"runId": "run-7"}},
            {"event": "worker_started", "observedAt": "2026-01-01T00:00:02Z",
             "details": {"memberId": "peer-1", "dispatchId": "d-1", "taskId": "t-1",
                         "launch": {"requested": {"agent": "trae", "model": "gpt-5.4"},
                                    "effective": {"agent": "trae", "model": "gpt-5.4"}}}},
            {"event": "worker_started", "observedAt": "2026-01-01T00:00:02Z",
             "details": {"memberId": "peer-2", "dispatchId": "d-2", "taskId": "t-2"}},
            {"event": "worker_released", "observedAt": "2026-01-01T00:00:03Z",
             "details": {"memberId": "peer-1", "state": "released"}},
            {"event": "worker_stop_unknown", "details": {"memberId": "peer-2"}},
        ]
        document = overview.member_rows(
            plan=plan(), plan_sha256=PLAN_SHA,
            bindings={"peer-1": {"path": "/srv/w1", "selector": "path:/srv/w1"},
                      "peer-2": {"path": "/srv/w2", "selector": "path:/srv/w2"}},
            slots=slots, slot_logs={"slot-00": log},
            terminal_handles={"slot-00": "term-1"},
            diff_stat=lambda worktree: {"filesChanged": 0, "files": []},
            observed_at="2026-01-01T00:00:09Z")
        first, second = document["members"]
        self.assertEqual(first["runId"], "run-7")
        self.assertEqual(first["dispatchId"], "d-1")
        self.assertEqual(first["dispatchState"], "started")
        self.assertEqual(first["controllerTerminal"], "term-1")
        self.assertEqual(first["controllerPhase"], "running")
        self.assertEqual(first["release"], {"memberId": "peer-1", "state": "released"})
        self.assertEqual(first["worktree"], "/srv/w1")
        # The launch receipt is a projection field, not a separate document.
        self.assertEqual(first["launch"]["effective"]["model"], "gpt-5.4")
        self.assertIsNone(second["launch"])
        # A Worker whose stop could not be proven keeps the unproven fact in its own row.
        self.assertEqual(second["dispatchState"], "unverifiable")
        self.assertIn("worker_stop_unproven", [gap["code"] for gap in second["gaps"]])
        # A member-level gap does not become a trial-level one.
        self.assertEqual(document["gaps"], [])

    def test_capture_row_fills_a_member_whose_slot_log_is_gone(self):
        slots = [{"slotId": "slot-00", "group": "g1", "members": ["peer-1", "peer-2"]}]
        captures = {"slot-00": {
            "members": [{"memberId": "peer-1", "runId": "run-9", "dispatchId": "d-9",
                         "dispatchState": "released", "worktree": "/srv/w1",
                         "evidence": {"head": "f" * 40, "diffSha256": "1" * 64}}],
            "usage": {"peer-1": {"final": False, "coverage": "unknown", "state": "unavailable",
                                 "receipt": None, "gaps": ["usage_source_unavailable"]}},
        }}
        document = overview.member_rows(
            plan=plan(), plan_sha256=PLAN_SHA, bindings={}, slots=slots, slot_logs={},
            captures=captures, diff_stat=lambda worktree: {"filesChanged": 1, "files": []})
        first = document["members"][0]
        self.assertEqual(first["runId"], "run-9")
        self.assertEqual(first["dispatchId"], "d-9")
        self.assertEqual(first["head"], "f" * 40)
        self.assertEqual(first["diffSha256"], "1" * 64)
        # Usage coverage is the recorded fact; a counter the record did not carry stays null.
        self.assertEqual(first["usage"]["coverage"], "unknown")
        self.assertIsNone(first["usage"]["tokens"])
        self.assertIs(first["usage"]["final"], False)

    def test_an_unreadable_diff_is_a_gap_and_not_a_zero_diff(self):
        slots = [{"slotId": "slot-00", "group": "g1", "members": ["peer-1", "peer-2"]}]

        def explode(worktree):
            raise OSError("git missing")

        document = overview.member_rows(
            plan=plan(), plan_sha256=PLAN_SHA,
            bindings={"peer-1": {"path": "/srv/w1"}, "peer-2": {"path": "/srv/w2"}},
            slots=slots, slot_logs={}, diff_stat=explode)
        row = document["members"][0]
        self.assertIsNone(row["diff"])
        self.assertEqual([gap["code"] for gap in row["gaps"]], ["diff_summary_unavailable"])

    def test_a_corrupt_slot_log_is_reported_at_trial_level(self):
        slots = [{"slotId": "slot-00", "group": "g1", "members": ["peer-1", "peer-2"]}]

        def broken(_records):
            raise ValueError("bad record")

        original = overview.controller_module.fold
        overview.controller_module.fold = broken
        self.addCleanup(setattr, overview.controller_module, "fold", original)
        document = overview.member_rows(
            plan=plan(), plan_sha256=PLAN_SHA, bindings={}, slots=slots,
            slot_logs={"slot-00": [{"event": "x"}]}, diff_stat=lambda worktree: None)
        self.assertEqual([gap["code"] for gap in document["gaps"]],
                         ["slot_log_unreadable", "slot_log_unreadable"])


def summary_document(rows, *, rule=None, selection=None, hidden=None):
    return {
        "schemaVersion": 1,
        "trial": {"trialId": "trial-m5", "runId": "run-1", "members": ["peer-1", "peer-2"],
                  "cutoffAt": "2026-01-01T01:00:00+00:00", "baselineHash": "0" * 64,
                  "adapter": {"name": "mls-bench", "version": 1}, "configHash": "1" * 64,
                  "registeredAt": "2026-01-01T00:00:00+00:00"},
        "rule": rule or {"direction": "maximize",
                         "tieBreak": ["earliestAccepted", "candidateSha256"]},
        "submissions": rows,
        "selection": selection,
        "hidden": hidden,
        "configHash": "1" * 64,
        "isolation": {"tier": "tier1-cooperative"},
        "cutoff": {"trial": None, "members": {}},
        "queue": {"members": {}, "depth": 0},
    }


def submission(submission_id, member, score, *, outcome="valid", eligible=True, late=False,
               accepted="2026-01-01T00:10:00+00:00"):
    return {
        "submissionId": submission_id, "memberId": member, "requestId": "req-" + submission_id,
        "state": "finished", "acceptedAt": accepted,
        "candidateSha256": (submission_id[-1] * 64),
        "manifest": [{"path": "src/kernel.py", "sha256": "2" * 64, "size": 10}],
        "editReport": {"inside": [["src/kernel.py", 1, 2]]},
        "claimed": {"score": 99.0, "outcome": "valid"},
        "outcome": outcome, "score": score, "reason": None,
        "finishedAt": accepted, "eligible": eligible, "late": late,
    }


class EvaluationDocumentTest(unittest.TestCase):
    def test_publishes_public_results_only(self):
        declared = {"adapter": "mls-bench", "version": 1, "configSha256": "1" * 64}
        document = overview.evaluation_document(
            plan=plan(evaluator=declared), plan_sha256=PLAN_SHA,
            summary=summary_document([submission("sub-1", "peer-1", 1.5)]))
        row = document["submissions"][0]
        self.assertNotIn("manifest", row)
        self.assertNotIn("editReport", row)
        # The Worker's own claim is untrusted metadata; it never appears as a score.
        self.assertNotIn("claimed", row)
        self.assertEqual(row["score"], 1.5)
        self.assertEqual(document["counts"], {"submissions": 1, "finished": 1, "eligible": 1})
        self.assertEqual(document["best"]["submissionId"], "sub-1")
        self.assertEqual(document["best"]["source"], "declared_rule")
        self.assertEqual(document["adapter"], declared)

    def test_best_follows_the_declared_direction_and_tie_break(self):
        rows = [submission("sub-1", "peer-1", 2.0),
                submission("sub-2", "peer-2", 5.0),
                submission("sub-3", "peer-1", 5.0, accepted="2026-01-01T00:05:00+00:00")]
        maximized = overview.evaluation_document(
            plan=plan(), plan_sha256=PLAN_SHA, summary=summary_document(rows))
        # Equal scores: earliest acceptance wins, then the candidate hash.
        self.assertEqual(maximized["best"]["submissionId"], "sub-3")
        minimized = overview.evaluation_document(
            plan=plan(direction="minimize"), plan_sha256=PLAN_SHA,
            summary=summary_document(rows, rule={"direction": "minimize",
                                                 "tieBreak": ["earliestAccepted",
                                                              "candidateSha256"]}))
        self.assertEqual(minimized["best"]["submissionId"], "sub-1")
        self.assertEqual(minimized["rule"]["direction"], "minimize")

    def test_ineligible_and_invalid_rows_never_become_best(self):
        rows = [submission("sub-1", "peer-1", 9.0, eligible=False, late=True),
                submission("sub-2", "peer-2", None, outcome="invalid", eligible=False),
                submission("sub-3", "peer-1", 1.0, accepted="2026-01-01T00:02:00+00:00")]
        document = overview.evaluation_document(
            plan=plan(), plan_sha256=PLAN_SHA, summary=summary_document(rows))
        self.assertEqual(document["best"]["submissionId"], "sub-3")
        self.assertEqual(document["counts"]["eligible"], 1)
        self.assertIsNone(document["submissions"][1]["score"])

    def test_invalid_reason_is_sanitized_but_a_valid_reason_passes_through(self):
        invalid = submission("sub-2", "peer-2", None, outcome="invalid", eligible=False)
        invalid["reason"] = "hidden-verification-failed: test_secret_42"
        valid = submission("sub-1", "peer-1", 1.0)
        valid["reason"] = "all checks passed"
        document = overview.evaluation_document(
            plan=plan(), plan_sha256=PLAN_SHA,
            summary=summary_document([invalid, valid]))
        reasons = {row["submissionId"]: row["reason"] for row in document["submissions"]}
        # An `invalid` reason is harness text and may name hidden material; the projection uses
        # the same fixed label as every other public surface.
        self.assertEqual(reasons["sub-2"], "harness_reported_invalid")
        self.assertEqual(reasons["sub-1"], "all checks passed")
        self.assertNotIn("test_secret_42", json.dumps(document))

    def test_frozen_selection_wins_over_a_re_derivation(self):
        rows = [submission("sub-1", "peer-1", 1.0), submission("sub-2", "peer-2", 4.0)]
        frozen = {"frozen": True, "frozenAt": "2026-01-01T00:30:00+00:00",
                  "selectionHash": "3" * 64,
                  "candidate": {"submissionId": "sub-1", "memberId": "peer-1", "score": 1.0,
                                "acceptedAt": "2026-01-01T00:10:00+00:00",
                                "finishedAt": "2026-01-01T00:10:00+00:00",
                                "candidateSha256": "1" * 64}}
        document = overview.evaluation_document(
            plan=plan(), plan_sha256=PLAN_SHA,
            summary=summary_document(rows, selection=frozen))
        self.assertEqual(document["best"]["submissionId"], "sub-1")
        self.assertEqual(document["best"]["source"], "frozen_selection")
        self.assertEqual(document["selection"], {"frozen": True,
                                                 "selectionHash": "3" * 64,
                                                 "frozenAt": "2026-01-01T00:30:00+00:00"})
        self.assertEqual(document["gaps"], [])

    def test_a_frozen_candidate_outside_the_projection_is_a_gap(self):
        frozen = {"frozen": True, "frozenAt": "2026-01-01T00:30:00+00:00",
                  "selectionHash": "3" * 64,
                  "candidate": {"submissionId": "sub-9", "memberId": "peer-1", "score": 1.0}}
        document = overview.evaluation_document(
            plan=plan(), plan_sha256=PLAN_SHA,
            summary=summary_document([submission("sub-1", "peer-1", 1.0)], selection=frozen))
        self.assertEqual([gap["code"] for gap in document["gaps"]],
                         ["evaluation_selection_unmatched"])

    def test_a_rule_the_plan_did_not_fix_is_a_gap_and_the_plan_wins(self):
        document = overview.evaluation_document(
            plan=plan(direction="minimize"), plan_sha256=PLAN_SHA,
            summary=summary_document([submission("sub-1", "peer-1", 1.0)],
                                     rule={"direction": "maximize",
                                           "tieBreak": ["earliestAccepted",
                                                        "candidateSha256"]}))
        self.assertEqual([gap["code"] for gap in document["gaps"]],
                         ["evaluation_rule_mismatch"])
        self.assertEqual(document["rule"]["direction"], "minimize")

    def test_hidden_material_is_reported_as_a_boolean_only(self):
        document = overview.evaluation_document(
            plan=plan(), plan_sha256=PLAN_SHA,
            summary=summary_document([submission("sub-1", "peer-1", 1.0)],
                                     hidden={"scores": {"sub-1": 7.0}}))
        self.assertEqual(document["hidden"], {"recorded": True})
        self.assertNotIn("7.0", json.dumps(document))


class ProjectionFileTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)

    def test_write_replaces_one_file_and_read_returns_it(self):
        document = {"schemaVersion": 1, "kind": "peer_trial_members", "members": []}
        receipt = overview.write(self.root, overview.MEMBERS_FILE, document)
        self.assertEqual(overview.read(self.root, overview.MEMBERS_FILE), document)
        self.assertTrue(os.path.basename(receipt["path"]).endswith(".json"))
        self.assertEqual(len(receipt["sha256"]), 64)
        overview.write(self.root, overview.MEMBERS_FILE, dict(document, observedAt="later"))
        self.assertEqual(overview.read(self.root, overview.MEMBERS_FILE)["observedAt"], "later")

    def test_read_of_a_missing_or_damaged_projection_is_none(self):
        self.assertIsNone(overview.read(self.root, overview.EVALUATION_FILE))
        (self.root / overview.EVALUATION_FILE).write_text("{not json", encoding="utf-8")
        self.assertIsNone(overview.read(self.root, overview.EVALUATION_FILE))


class AdapterRegistryTest(unittest.TestCase):
    def test_an_unavailable_adapter_is_refused_by_name(self):
        from peer_swarm import adapters
        with self.assertRaises(Refusal) as caught:
            adapters.for_evaluator({"adapter": "unknown-bench", "version": 9}, {})
        self.assertEqual(caught.exception.code, "evaluator_adapter_unsupported")

    def test_the_public_adapter_is_reachable_by_its_declared_identity(self):
        from peer_swarm import adapters
        adapter = adapters.for_evaluator({"adapter": "mls-bench", "version": 1}, {
            "harnessCommand": ["/usr/bin/score"],
            "formula": "throughput-v1",
            "editSurface": {"allowedLineRanges": {"src/kernel.py": [[1, 2]]}},
        })
        described = adapter.describe()
        self.assertEqual((described["name"], described["version"]), ("mls-bench", 1))
        self.assertEqual(adapter.metric, "iterations/second")


if __name__ == "__main__":
    unittest.main()
