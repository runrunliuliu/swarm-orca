"""Evaluator protocol: idempotency, membership isolation, bounds, cutoff, selection, isolation.

The suite is D-level (deterministic, offline). It runs a real child process (`tests/fixtures/
peer-evaluator/harness.py`) but no benchmark, model or service deployment. Native integration (I)
and real-agent evaluation (L) are reported as NOT_RUN in the delivery notes, not inferred here.
"""

import copy
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import shutil
import sys
import tempfile
import unittest
from unittest.mock import patch

from peer_swarm.adapters.mls_bench import MlsBenchAdapter
from peer_swarm.errors import Refusal
from peer_swarm.evaluator import Evaluator
from peer_swarm.queue import FairQueue
from peer_swarm.runner import isolation_declaration, sanitize_environment

FIXTURES = Path(__file__).resolve().parents[1] / "fixtures" / "peer-evaluator"
HARNESS = FIXTURES / "harness.py"
BASELINE = FIXTURES / "baseline"

PROTECTED = (BASELINE / "src" / "kernel.py").read_text(encoding="utf-8")
# One extra work line inside the editable region; derived from the fixture so the two cannot drift.
EDITED = PROTECTED.replace("    work = 3\n", "    work = 3\n    work = 4\n")
ALLOWED = {"src/kernel.py": [[7, 10]]}


def stamp(seconds):
    return datetime.fromtimestamp(seconds, timezone.utc).isoformat()


def surface(new_files=None):
    return {"allowedLineRanges": dict(ALLOWED), "allowedNewFiles": new_files or []}


class EvaluatorTest(unittest.TestCase):
    """Shared harness setup; each test gets its own store and member worktrees."""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.baseline = self.root / "baseline"
        shutil.copytree(BASELINE, self.baseline)
        self.members = ("member-a", "member-b")
        self.worktrees = {}
        for member in self.members:
            target = self.root / f"worktree-{member}"
            shutil.copytree(BASELINE, target)
            self.worktrees[member] = target
        self.now = [1_000_000.0]
        self.clock = lambda: self.now[0]
        self.trial = "trial-1"
        self.run = "run-1"

    # -- construction ---------------------------------------------------------------------

    def config(self, behavior="throughput", **overrides):
        config = {
            "schemaVersion": 1,
            "adapter": {"name": "mls-bench", "version": 1},
            "score": {"direction": "maximize",
                      "tieBreak": ["earliestAccepted", "candidateSha256"]},
            "queue": {"maxOutstandingPerMember": 4, "maxQueueDepth": 16},
            "limits": {"wallSeconds": 10, "cpuSeconds": 8,
                       "memoryBytes": 512 * 1024 * 1024, "outputBytes": 8192, "threads": 1},
            "cpuAffinity": None,
            "isolation": {"tier": "tier1-cooperative"},
            "cutoff": {"drainSeconds": 5, "lateResultsArchived": True},
            "adapterConfig": {
                "harnessCommand": [sys.executable, str(HARNESS), "--repo", "{repo}",
                                   "--output", "{output}", "--behavior", behavior],
                "formula": "throughput-v1",
                "editSurface": surface(["src/extra*.py"]),
            },
        }
        for key, value in overrides.items():
            if isinstance(value, dict) and isinstance(config.get(key), dict):
                config[key] = {**config[key], **value}
            else:
                config[key] = value
        return config

    def build(self, behavior="throughput", *, name="store", register=True,
              cutoff_seconds=3600, members=None, **overrides):
        store = self.root / name
        store.mkdir(mode=0o700)
        config = self.config(behavior, **overrides)
        adapter = MlsBenchAdapter(config["adapterConfig"])
        evaluator = Evaluator(store, config=config, adapter=adapter, clock=self.clock)
        if register:
            evaluator.register_trial(
                trial_id=self.trial, run_id=self.run,
                members=list(members or self.members),
                cutoff_at=stamp(self.now[0] + cutoff_seconds),
                baseline_root=str(self.baseline),
                candidate_roots={member: str(self.worktrees[member])
                                 for member in (members or self.members)})
        return evaluator

    def request(self, member="member-a", request_id="request-1", files=None, **extra):
        request = {"schemaVersion": 1, "trialId": self.trial, "runId": self.run,
                   "memberId": member, "requestId": request_id,
                   "files": files if files is not None else ["src/kernel.py"]}
        request.update(extra)
        return request

    def submit(self, evaluator, member="member-a", request_id="request-1", text=EDITED,
               files=None, **extra):
        self.write_worktree(member, text)
        return evaluator.submit(self.request(member, request_id, files, **extra))

    def write_worktree(self, member, text=EDITED):
        (self.worktrees[member] / "src" / "kernel.py").write_text(text, encoding="utf-8")

    def refusal(self, callable_):
        with self.assertRaises(Refusal) as caught:
            callable_()
        return caught.exception

    # -- registration ---------------------------------------------------------------------

    def test_register_trial_is_replayable_and_immutable(self):
        evaluator = self.build(name="store-a")
        replay = evaluator.register_trial(
            trial_id=self.trial, run_id=self.run, members=list(self.members),
            cutoff_at=stamp(self.now[0] + 3600), baseline_root=str(self.baseline),
            candidate_roots={member: str(self.worktrees[member]) for member in self.members})
        self.assertTrue(replay["replayed"])
        conflict = self.refusal(lambda: evaluator.register_trial(
            trial_id=self.trial, run_id=self.run, members=list(self.members),
            cutoff_at=stamp(self.now[0] + 7200), baseline_root=str(self.baseline),
            candidate_roots={member: str(self.worktrees[member]) for member in self.members}))
        self.assertEqual(conflict.code, "evaluator_trial_conflict")

    def test_insecure_store_root_is_refused(self):
        store = self.root / "open-store"
        store.mkdir(mode=0o700)
        os.chmod(store, 0o755)
        with self.assertRaises(Refusal) as caught:
            Evaluator(store, config=self.config(), adapter=MlsBenchAdapter(
                self.config()["adapterConfig"]))
        self.assertEqual(caught.exception.code, "evaluator_root_insecure")

    def test_symlinked_store_root_is_refused(self):
        real = self.root / "real-store"
        real.mkdir(mode=0o700)
        link = self.root / "link-store"
        link.symlink_to(real, target_is_directory=True)
        with self.assertRaises(Refusal) as caught:
            Evaluator(link, config=self.config(), adapter=MlsBenchAdapter(
                self.config()["adapterConfig"]))
        self.assertEqual(caught.exception.code, "evaluator_root_insecure")

    # -- idempotency and conflicts --------------------------------------------------------

    def test_duplicate_request_replays_and_different_bytes_conflict(self):
        evaluator = self.build(name="store-a")
        first = self.submit(evaluator, request_id="request-1")
        replay = evaluator.submit(self.request("member-a", "request-1"))
        self.assertTrue(replay["replayed"])
        self.assertEqual(replay["submissionId"], first["submissionId"])
        changed = EDITED.replace("work = 4", "work = 5")
        self.write_worktree("member-a", changed)
        conflict = self.refusal(lambda: evaluator.submit(self.request("member-a", "request-1")))
        self.assertEqual(conflict.code, "evaluator_submission_conflict")

    def test_replay_after_cutoff_returns_the_same_submission(self):
        evaluator = self.build(name="store-a", cutoff_seconds=60)
        first = self.submit(evaluator, "member-a", "request-a")
        evaluator.cutoff(trial_id=self.trial, reason="stop now")
        replay = evaluator.submit(self.request("member-a", "request-a"))
        self.assertTrue(replay["replayed"])
        self.assertEqual(replay["submissionId"], first["submissionId"])

    def test_declared_candidate_hash_must_match(self):
        evaluator = self.build(name="store-a")
        self.write_worktree("member-a")
        self.write_worktree("member-a")
        bad = self.refusal(lambda: evaluator.submit(
            self.request(candidateSha256="0" * 64)))
        self.assertEqual(bad.code, "evaluator_candidate_hash_mismatch")

    def test_unsupported_schema_version_is_refused(self):
        evaluator = self.build(name="store-a")
        request = self.request()
        request["schemaVersion"] = 2
        self.assertEqual(self.refusal(lambda: evaluator.submit(request)).code,
                         "evaluator_schema_unsupported")

    # -- membership isolation -------------------------------------------------------------

    def test_non_member_submission_is_refused(self):
        evaluator = self.build(name="store-a", members=("member-a",))
        self.write_worktree("member-a")
        wrong_member = self.refusal(lambda: evaluator.submit(
            self.request(member="member-b", request_id="request-1")))
        self.assertEqual(wrong_member.code, "evaluator_member_mismatch")
        wrong_run = self.request(member="member-a", request_id="request-2")
        wrong_run["runId"] = "run-other"
        self.assertEqual(self.refusal(lambda: evaluator.submit(wrong_run)).code,
                         "evaluator_member_mismatch")

    def test_member_cannot_read_another_members_status_or_result(self):
        evaluator = self.build(name="store-a")
        first = self.submit(evaluator, "member-a", "request-a")
        second = self.submit(evaluator, "member-b", "request-b")
        evaluator.drain()
        status = evaluator.status(trial_id=self.trial, run_id=self.run, member_id="member-a")
        self.assertEqual([row["submissionId"] for row in status["submissions"]],
                         [first["submissionId"]])
        cross = self.refusal(lambda: evaluator.result(
            trial_id=self.trial, run_id=self.run, member_id="member-a",
            submission_id=second["submissionId"]))
        self.assertEqual(cross.code, "evaluator_member_mismatch")
        # A random id and another member's id receive the same refusal: no existence oracle.
        unknown = self.refusal(lambda: evaluator.result(
            trial_id=self.trial, run_id=self.run, member_id="member-a",
            submission_id="sub-" + "0" * 24))
        self.assertEqual(unknown.code, "evaluator_submission_unknown")

    def test_worker_result_projection_has_no_harness_output(self):
        evaluator = self.build(name="store-a")
        submitted = self.submit(evaluator)
        evaluator.drain()
        result = evaluator.result(trial_id=self.trial, run_id=self.run,
                                  member_id="member-a",
                                  submission_id=submitted["submissionId"])
        self.assertEqual(result["outcome"], "valid")
        for key in ("process", "output", "sandbox", "manifest"):
            self.assertNotIn(key, result)

    # -- queue bounds and fairness --------------------------------------------------------

    def test_per_member_and_global_queue_bounds(self):
        evaluator = self.build(
            name="store-a",
            queue={"maxOutstandingPerMember": 1, "maxQueueDepth": 1})
        self.submit(evaluator, "member-a", "request-a1")
        member_limit = self.refusal(lambda: self.submit(
            evaluator, "member-a", "request-a2"))
        self.assertEqual(member_limit.code, "evaluator_member_limit")
        second_member = self.refusal(lambda: self.submit(
            evaluator, "member-b", "request-b1"))
        self.assertEqual(second_member.code, "evaluator_queue_full")

    def test_the_admission_bound_is_persistent_across_clients(self):
        # A Worker entry is a fresh process per submission, so the bound must be read from the
        # stored states: a second client on the same store still sees the first admission.
        evaluator = self.build(
            name="store-persistent",
            queue={"maxOutstandingPerMember": 1, "maxQueueDepth": 4})
        self.submit(evaluator, "member-a", "request-a1")
        second = Evaluator(self.root / "store-persistent", config=evaluator.config,
                           adapter=evaluator.adapter, clock=self.clock)
        limit = self.refusal(lambda: self.submit(second, "member-a", "request-a2"))
        self.assertEqual(limit.code, "evaluator_member_limit")

    def test_recover_reports_over_bound_admissions_as_already(self):
        # Stored submissions can outnumber a later, narrower bound (a plan/config change). They must
        # be surfaced as `already`, never silently dropped, so the drain can record the reason.
        wide = self.build(name="store-overflow",
                          queue={"maxOutstandingPerMember": 4, "maxQueueDepth": 8})
        self.submit(wide, "member-a", "request-a1")
        self.submit(wide, "member-a", "request-a2")
        narrow = Evaluator(self.root / "store-overflow",
                           config=self.config(queue={"maxOutstandingPerMember": 1,
                                                     "maxQueueDepth": 8}),
                           adapter=wide.adapter, clock=self.clock)
        recovered = narrow.recover()
        self.assertEqual(len(recovered["requeued"]), 1)
        self.assertEqual(len(recovered["already"]), 1)

    def test_round_robin_is_stable_and_does_not_starve(self):
        queue = FairQueue(max_queue_depth=8, max_outstanding_per_member=4)
        for member, token in (("a", "a1"), ("a", "a2"), ("a", "a3"),
                              ("b", "b1"), ("b", "b2")):
            queue.push(member, token)
        order = []
        while True:
            token = queue.pop()
            if token is None:
                break
            order.append(token)
        self.assertEqual(order, ["a1", "b1", "a2", "b2", "a3"])

    # -- classification -------------------------------------------------------------------

    def test_outcome_classification(self):
        cases = (
            ("invalid", "invalid", None),
            ("crash", "error", None),
            ("missing", "error", None),
            ("unparsable", "error", None),
            ("inf", "error", None),
        )
        for behavior, outcome, score in cases:
            with self.subTest(behavior=behavior):
                evaluator = self.build(behavior, name=f"store-{behavior}")
                submitted = self.submit(evaluator)
                evaluator.drain()
                result = evaluator.result(trial_id=self.trial, run_id=self.run,
                                          member_id="member-a",
                                          submission_id=submitted["submissionId"])
                self.assertEqual(result["outcome"], outcome)
                self.assertIsNone(result["score"])

    def test_timeout_is_bounded_and_kills_the_child(self):
        evaluator = self.build("sleep", name="store-timeout",
                               limits={"wallSeconds": 1, "cpuSeconds": 1})
        submitted = self.submit(evaluator)
        started = datetime.now(timezone.utc)
        evaluator.drain()
        elapsed = (datetime.now(timezone.utc) - started).total_seconds()
        self.assertLess(elapsed, 20)
        result = evaluator.result(trial_id=self.trial, run_id=self.run,
                                  member_id="member-a",
                                  submission_id=submitted["submissionId"])
        self.assertEqual(result["outcome"], "timeout")
        archived = evaluator.archive_summary(trial_id=self.trial)
        self.assertEqual(archived["submissions"][0]["outcome"], "timeout")

    def test_invalid_reason_is_not_the_raw_harness_text(self):
        evaluator = self.build("invalid", name="store-invalid")
        submitted = self.submit(evaluator)
        evaluator.drain()
        result = evaluator.result(trial_id=self.trial, run_id=self.run,
                                  member_id="member-a",
                                  submission_id=submitted["submissionId"])
        self.assertEqual(result["outcome"], "invalid")
        # The harness's own text may name hidden material; the Worker projection is a fixed label.
        self.assertEqual(result["reason"], "harness_reported_invalid")
        summary = evaluator.archive_summary(trial_id=self.trial)
        self.assertEqual(summary["submissions"][0]["reason"], "synthetic-invalid")

    def test_claimed_label_and_score_are_never_used(self):
        evaluator = self.build(name="store-a")
        submitted = self.submit(evaluator, claimed={"score": 1e9, "outcome": "valid"})
        evaluator.drain()
        selection = evaluator.select(trial_id=self.trial)
        self.assertEqual(selection["candidate"]["score"], float(EDITED.count("work")))
        summary = evaluator.archive_summary(trial_id=self.trial)
        self.assertEqual(summary["submissions"][0]["claimed"],
                         {"trusted": False, "value": {"score": 1e9, "outcome": "valid"}})
        self.assertNotEqual(summary["submissions"][0]["score"], 1e9)

    # -- immutable bytes ------------------------------------------------------------------

    def test_evaluation_uses_the_stored_bytes_not_the_mutable_path(self):
        evaluator = self.build("digest", name="store-a")
        submitted = self.submit(evaluator)
        # The worktree changes after admission; the evaluated bytes must not change.
        self.write_worktree("member-a", PROTECTED.replace("work = 1", "work = 9"))
        result = evaluator.drain()["processed"][0]
        metrics = json.loads((evaluator.root / "runs" / submitted["submissionId"] /
                              "output" / "metrics.json").read_text(encoding="utf-8"))
        self.assertEqual(metrics["fileSha256"], submitted["manifest"][0]["sha256"])
        self.assertEqual(result["score"], 1.0)

    def test_submission_is_a_delta_over_a_multi_file_baseline(self):
        # A second baseline file that the Worker never submits must not read as a deletion.
        (self.baseline / "src" / "helper.py").write_text("VALUE = 1\n", encoding="utf-8")
        evaluator = self.build(name="store-a")
        submitted = self.submit(evaluator)  # only src/kernel.py
        self.assertEqual(submitted["editReport"]["baselineFiles"], 2)
        self.assertEqual(submitted["editReport"]["changedFiles"], 1)
        result = evaluator.drain()["processed"][0]
        self.assertEqual(result["outcome"], "valid")

    # -- isolation ------------------------------------------------------------------------

    def test_child_environment_and_descriptors_are_sanitized(self):
        evaluator = self.build("env", name="store-a")
        secrets = {"ORCA_AGENT_LAUNCH_TOKEN": "private-token",
                   "AWS_SECRET_ACCESS_KEY": "private-aws",
                   "OPENAI_API_KEY": "private-openai",
                   "EVALUATOR_HIDDEN_ROOT": "/private/hidden"}
        with patch.dict(os.environ, secrets):
            submitted = self.submit(evaluator)
            evaluator.drain()
        metrics = json.loads((evaluator.root / "runs" / submitted["submissionId"] /
                              "output" / "metrics.json").read_text(encoding="utf-8"))
        self.assertEqual(metrics["leaked"], [])
        self.assertFalse(metrics["fd3Open"])
        result = evaluator.result(trial_id=self.trial, run_id=self.run,
                                  member_id="member-a",
                                  submission_id=submitted["submissionId"])
        self.assertEqual(result["outcome"], "valid")

    def test_adapter_environment_refuses_credential_shaped_names(self):
        refused = self.refusal(lambda: sanitize_environment(
            os.environ, home="/tmp/home", temp="/tmp/temp", threads=1,
            extra={"OPENAI_API_KEY": "x"}))
        self.assertEqual(refused.code, "evaluator_adapter_config_invalid")

    def test_adapter_environment_refuses_reserved_sandbox_names(self):
        for name in ("PATH", "HOME", "TMPDIR", "TMP", "TEMP"):
            with self.subTest(name=name):
                refused = self.refusal(lambda: sanitize_environment(
                    os.environ, home="/tmp/home", temp="/tmp/temp", threads=1,
                    extra={name: "/elsewhere"}))
                self.assertEqual(refused.code, "evaluator_adapter_config_invalid")
        exported = sanitize_environment(os.environ, home="/tmp/home", temp="/tmp/temp",
                                        threads=2, extra={"MLS_BENCH_TASK": "synthetic"})
        self.assertEqual(exported["MLS_BENCH_TASK"], "synthetic")
        self.assertEqual(exported["OMP_NUM_THREADS"], "2")

    def test_isolation_declaration_is_tier1_and_says_what_it_does_not_claim(self):
        declaration = isolation_declaration("tier1-cooperative")
        self.assertTrue(declaration["separateProcess"])
        self.assertFalse(declaration["importsCandidateCode"])
        self.assertFalse(declaration["kernelSandbox"])
        self.assertTrue(declaration["sameUid"])
        self.assertIn("not exclusive physical cores", declaration["cpuAffinity"])
        self.assertTrue(any("same-UID" in claim for claim in declaration["nonClaims"]))
        self.assertEqual(self.refusal(lambda: isolation_declaration("tier2-enforced")).code,
                         "evaluator_isolation_tier_unsupported")

    # -- cutoff and selection -------------------------------------------------------------

    def test_late_result_is_archived_but_never_selected(self):
        evaluator = self.build(name="store-a", cutoff_seconds=60)
        submitted = self.submit(evaluator)
        self.now[0] += 120  # cutoff passes while the submission is still queued
        evaluator.drain()
        result = evaluator.result(trial_id=self.trial, run_id=self.run,
                                  member_id="member-a",
                                  submission_id=submitted["submissionId"])
        self.assertEqual(result["outcome"], "valid")
        self.assertFalse(result["eligible"])
        selection = evaluator.select(trial_id=self.trial)
        self.assertIsNone(selection["candidate"])
        self.assertIn({"submissionId": submitted["submissionId"],
                       "reason": "finished_after_cutoff"}, selection["ineligible"])
        summary = evaluator.archive_summary(trial_id=self.trial)
        self.assertTrue(summary["submissions"][0]["late"])
        self.assertEqual(summary["submissions"][0]["outcome"], "valid")

    def test_submission_after_cutoff_is_refused(self):
        evaluator = self.build(name="store-a", cutoff_seconds=60)
        notified = evaluator.cutoff(trial_id=self.trial, reason="synthetic cutoff")
        self.assertFalse(notified["replayed"])
        replay = evaluator.cutoff(trial_id=self.trial, reason="ignored second reason")
        self.assertTrue(replay["replayed"])
        self.write_worktree("member-a")
        refused = self.refusal(lambda: evaluator.submit(
            self.request("member-a", "request-1")))
        self.assertEqual(refused.code, "evaluator_cutoff_reached")

    def test_member_cutoff_only_fences_that_member(self):
        evaluator = self.build(name="store-a", cutoff_seconds=3600)
        evaluator.cutoff(trial_id=self.trial, reason="member done", member_id="member-a")
        self.write_worktree("member-a")
        self.assertEqual(self.refusal(lambda: evaluator.submit(
            self.request("member-a", "request-a"))).code, "evaluator_cutoff_reached")
        self.submit(evaluator, "member-b", "request-b")

    def test_selection_tie_breaks_on_earliest_acceptance(self):
        evaluator = self.build(name="store-a")
        first = self.submit(evaluator, "member-a", "request-a")
        self.now[0] += 5
        second = self.submit(evaluator, "member-b", "request-b")
        evaluator.drain()
        selection = evaluator.select(trial_id=self.trial)
        self.assertEqual(selection["candidate"]["score"], float(EDITED.count("work")))
        # Equal scores: member-a's earlier acceptance wins, never member name or hash order.
        self.assertEqual(selection["candidate"]["submissionId"], first["submissionId"])
        self.assertNotEqual(first["submissionId"], second["submissionId"])

    def test_minimize_direction_selects_the_lowest_score(self):
        config = self.config("throughput")
        config["score"]["direction"] = "minimize"
        adapter = MlsBenchAdapter(config["adapterConfig"])
        adapter.direction = "minimize"
        store = self.root / "store-min"
        store.mkdir(mode=0o700)
        evaluator = Evaluator(store, config=config, adapter=adapter, clock=self.clock)
        evaluator.register_trial(
            trial_id=self.trial, run_id=self.run, members=list(self.members),
            cutoff_at=stamp(self.now[0] + 3600), baseline_root=str(self.baseline),
            candidate_roots={member: str(self.worktrees[member]) for member in self.members})
        self.submit(evaluator, "member-a", "request-a",
                    text=PROTECTED.replace("work = 1", "work = 1\n    work = 2"))
        self.now[0] += 1
        self.submit(evaluator, "member-b", "request-b",
                    text=EDITED.replace("work = 4", "work = 4\n    work = 5"))
        evaluator.drain()
        selection = evaluator.select(trial_id=self.trial)
        self.assertEqual(selection["rule"]["direction"], "minimize")
        self.assertEqual(selection["candidate"]["memberId"], "member-a")

    def test_frozen_selection_is_not_replaced_by_hidden_scores(self):
        evaluator = self.build(name="store-a")
        self.submit(evaluator, "member-a", "request-a",
                    text=PROTECTED.replace("work = 1", "work = 1\n    work = 2"))
        self.now[0] += 1
        self.submit(evaluator, "member-b", "request-b",
                    text=PROTECTED.replace("work = 1", "work = 1\n    work = 2\n    work = 3"))
        evaluator.drain()
        frozen = evaluator.freeze_selection(trial_id=self.trial)["selection"]
        primary = frozen["candidate"]["submissionId"]
        other = [row["submissionId"] for row in frozen["eligible"]
                 if row["submissionId"] != primary][0]
        recorded = evaluator.record_hidden(trial_id=self.trial,
                                           scores={primary: 1.0, other: 100.0})
        self.assertFalse(recorded["selectionChanged"])
        self.assertEqual(recorded["primarySubmissionId"], primary)
        self.assertEqual(recorded["hiddenRanking"][0], other)
        after = evaluator.select(trial_id=self.trial)
        self.assertEqual(after["candidate"]["submissionId"], primary)
        replay = evaluator.freeze_selection(trial_id=self.trial)
        self.assertTrue(replay["replayed"])
        self.assertEqual(replay["selection"]["candidate"]["submissionId"], primary)

    def test_hidden_scoring_requires_a_frozen_selection(self):
        evaluator = self.build(name="store-a")
        submitted = self.submit(evaluator)
        evaluator.drain()
        refused = self.refusal(lambda: evaluator.record_hidden(
            trial_id=self.trial, scores={submitted["submissionId"]: 1.0}))
        self.assertEqual(refused.code, "evaluator_selection_required")

    # -- recovery -------------------------------------------------------------------------

    def test_recovery_requeues_queued_and_marks_running_unknown(self):
        evaluator = self.build(name="store-a")
        queued = self.submit(evaluator, "member-a", "request-a")
        restarted = Evaluator(evaluator.root, config=evaluator.config,
                              adapter=evaluator.adapter, clock=self.clock)
        recovered = restarted.recover()
        self.assertIn(queued["submissionId"], recovered["requeued"])
        self.assertEqual(restarted.drain()["processed"][0]["outcome"], "valid")

        other = self.submit(restarted, "member-b", "request-b")
        # Simulate a crash after the admission was marked running but before a result existed.
        restarted._set_state(other["submissionId"], state="running", startedAt=stamp(self.now[0]))
        third = Evaluator(evaluator.root, config=evaluator.config,
                          adapter=evaluator.adapter, clock=self.clock)
        recovered = third.recover()
        self.assertIn(other["submissionId"], recovered["unknown"])
        summary = third.archive_summary(trial_id=self.trial)
        row = [item for item in summary["submissions"]
               if item["submissionId"] == other["submissionId"]][0]
        self.assertEqual(row["outcome"], "unknown")
        self.assertIsNone(row["score"])

    def test_recovery_adopts_a_result_written_before_the_state_marker(self):
        evaluator = self.build(name="store-a")
        submitted = self.submit(evaluator)
        evaluator.drain()
        # Crash window: the result is durable, but the state marker still says `running`.
        evaluator._set_state(submitted["submissionId"], state="running",
                             startedAt=stamp(self.now[0]))
        restarted = Evaluator(evaluator.root, config=evaluator.config,
                              adapter=evaluator.adapter, clock=self.clock)
        recovered = restarted.recover()
        self.assertNotIn(submitted["submissionId"], recovered["unknown"])
        status = restarted.status(trial_id=self.trial, run_id=self.run, member_id="member-a")
        self.assertEqual(status["submissions"][0]["state"], "finished")
        self.assertEqual(status["submissions"][0]["outcome"], "valid")

    # -- configuration --------------------------------------------------------------------

    def test_config_and_adapter_mismatches_are_refused(self):
        cases = (
            ("unknown field", "evaluator_config_unknown_field"),
            ("tier2", "evaluator_isolation_tier_unsupported"),
            ("late results dropped", "evaluator_config_invalid"),
            ("cpu over wall", "evaluator_config_invalid"),
            ("direction mismatch", "evaluator_score_direction_mismatch"),
            ("adapter mismatch", "evaluator_adapter_mismatch"),
        )
        for label, code in cases:
            with self.subTest(label=label):
                store = self.root / f"store-{label.replace(' ', '-')}"
                store.mkdir(mode=0o700)
                config = copy.deepcopy(self.config())
                if label == "unknown field":
                    config["unknown"] = 1
                elif label == "direction mismatch":
                    config["score"]["direction"] = "minimize"
                elif label == "adapter mismatch":
                    config["adapter"] = {"name": "other", "version": 1}
                elif label == "tier2":
                    config["isolation"] = {"tier": "tier2-enforced"}
                elif label == "late results dropped":
                    config["cutoff"] = {"drainSeconds": 5, "lateResultsArchived": False}
                elif label == "cpu over wall":
                    config["limits"]["cpuSeconds"] = 30
                with self.assertRaises(Refusal) as caught:
                    Evaluator(store, config=config,
                              adapter=MlsBenchAdapter(config["adapterConfig"]),
                              clock=self.clock)
                self.assertEqual(caught.exception.code, code)

    def test_unavailable_cpu_affinity_is_refused(self):
        # os.sched_getaffinity is Linux-only; pin the affinity set so the refusal
        # is deterministic on every platform instead of probing the host's CPUs.
        with patch.object(os, "sched_getaffinity", create=True, return_value={0}):
            config = self.config()
            config["cpuAffinity"] = [1]
            store = self.root / "store-affinity"
            store.mkdir(mode=0o700)
            with self.assertRaises(Refusal) as caught:
                Evaluator(store, config=config,
                          adapter=MlsBenchAdapter(config["adapterConfig"]),
                          clock=self.clock)
        self.assertEqual(caught.exception.code, "evaluator_config_invalid")


    # -- run bindings (one trial, one Run per group) ---------------------------------------

    def trial_without_run(self, name="store-bindings"):
        store = self.root / name
        store.mkdir(mode=0o700)
        config = self.config()
        evaluator = Evaluator(store, config=config,
                              adapter=MlsBenchAdapter(config["adapterConfig"]), clock=self.clock)
        evaluator.register_trial(
            trial_id=self.trial, members=list(self.members),
            cutoff_at=stamp(self.now[0] + 3600), baseline_root=str(self.baseline),
            candidate_roots={member: str(self.worktrees[member]) for member in self.members})
        return evaluator

    def test_a_trial_registered_before_its_runs_binds_each_run_once(self):
        evaluator = self.trial_without_run()
        trial = evaluator.trial_public(evaluator._trial())
        self.assertIsNone(trial["runId"])
        self.assertEqual(trial["runs"], {})
        # No Run bound yet: a submit cannot name a membership that does not exist.
        self.write_worktree("member-a")
        self.assertEqual(self.refusal(lambda: evaluator.submit(
            self.request("member-a", "request-1"))).code, "evaluator_member_mismatch")

        first = evaluator.bind_run(trial_id=self.trial, run_id="run-1", members=["member-a"])
        self.assertFalse(first["replayed"])
        replay = evaluator.bind_run(trial_id=self.trial, run_id="run-1", members=["member-a"])
        self.assertTrue(replay["replayed"])
        self.assertEqual(self.refusal(lambda: evaluator.bind_run(
            trial_id=self.trial, run_id="run-1", members=["member-b"])).code,
            "evaluator_trial_conflict")
        self.assertEqual(self.refusal(lambda: evaluator.bind_run(
            trial_id=self.trial, run_id="run-2", members=["member-a"])).code,
            "evaluator_trial_conflict")
        self.assertEqual(self.refusal(lambda: evaluator.bind_run(
            trial_id=self.trial, run_id="run-3", members=["member-x"])).code,
            "evaluator_trial_invalid")

        evaluator.bind_run(trial_id=self.trial, run_id="run-2", members=["member-b"])
        self.submit(evaluator, "member-a", "request-a")
        wrong_run = self.request("member-a", "request-b")
        wrong_run["runId"] = "run-2"
        self.assertEqual(self.refusal(lambda: evaluator.submit(wrong_run)).code,
                         "evaluator_member_mismatch")
        second = self.request("member-b", "request-b")
        second["runId"] = "run-2"
        self.write_worktree("member-b")
        evaluator.submit(second)

        trial = evaluator.trial_public(evaluator._trial())
        self.assertEqual(trial["runs"], {"run-1": ["member-a"], "run-2": ["member-b"]})
        summary = evaluator.archive_summary(trial_id=self.trial)
        self.assertEqual(summary["runs"], {"run-1": ["member-a"], "run-2": ["member-b"]})
        self.assertEqual(sorted(row["memberId"] for row in summary["submissions"]),
                         ["member-a", "member-b"])

    def test_a_member_cutoff_resolves_the_bound_run(self):
        evaluator = self.trial_without_run(name="store-cutoff")
        evaluator.bind_run(trial_id=self.trial, run_id="run-1", members=["member-a"])
        evaluator.bind_run(trial_id=self.trial, run_id="run-2", members=["member-b"])
        recorded = evaluator.cutoff(trial_id=self.trial, reason="member done",
                                    member_id="member-b")
        self.assertEqual(recorded["scope"], "member")
        self.write_worktree("member-b")
        request = self.request("member-b", "request-b")
        request["runId"] = "run-2"
        self.assertEqual(self.refusal(lambda: evaluator.submit(request)).code,
                         "evaluator_cutoff_reached")
        self.assertEqual(self.refusal(lambda: evaluator.cutoff(
            trial_id=self.trial, reason="unknown", member_id="member-c")).code,
            "evaluator_member_mismatch")

    def test_a_store_written_before_bindings_existed_reads_its_registered_run(self):
        evaluator = self.build(name="store-legacy")
        (evaluator.root / "bindings.json").unlink()
        self.submit(evaluator, "member-a", "request-a")
        status = evaluator.status(trial_id=self.trial, run_id=self.run, member_id="member-a")
        self.assertEqual(len(status["submissions"]), 1)

    def test_a_client_with_a_different_config_cannot_admit_a_candidate(self):
        evaluator = self.build(name="store-config")
        other = self.config()
        other["queue"] = {"maxOutstandingPerMember": 2, "maxQueueDepth": 8}
        client = Evaluator(evaluator.root, config=other,
                           adapter=MlsBenchAdapter(other["adapterConfig"]), clock=self.clock)
        self.write_worktree("member-a")
        self.assertEqual(self.refusal(lambda: client.submit(
            self.request("member-a", "request-1"))).code, "evaluator_config_mismatch")

    def test_evaluation_rechecks_the_edit_surface_from_the_stored_bytes(self):
        evaluator = self.build(name="store-surface")
        # Admitted under the trial's own rules...
        admitted = self.submit(evaluator, "member-a", "request-1")
        self.assertEqual(admitted["state"], "queued")
        # ...and evaluated by a store handle whose surface is narrower: the stored bytes are judged
        # against the surface of the process that scores them, not trusted from admission.
        narrow = self.config()
        narrow["adapterConfig"]["editSurface"] = {"allowedLineRanges": {"src/kernel.py": [[1, 1]]},
                                                  "allowedNewFiles": []}
        strict = Evaluator(evaluator.root, config=narrow,
                           adapter=MlsBenchAdapter(narrow["adapterConfig"]), clock=self.clock)
        strict.recover()
        result = strict.drain()["processed"][0]
        self.assertEqual(result["outcome"], "error")
        self.assertEqual(result["reason"], "evaluator_edit_outside_surface")


if __name__ == "__main__":
    unittest.main()
