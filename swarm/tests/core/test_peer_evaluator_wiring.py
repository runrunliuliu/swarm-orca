"""Scheduler <-> evaluator end-to-end wiring (issue #170).

The live failure this guards: the production path declared an evaluator, never registered the trial,
so every Worker submission was refused `evaluator_trial_unknown` and the closing `archive_summary`
refused for the same reason. The evaluator's own unit tests could not see it — they call
`register_trial` themselves.

These tests therefore run the **real** store, the real adapter and the synthesized fixture harness
under a scripted native side: registration at startup, one Run binding per wave, the Worker-side
binding + submit path, cutoff recording, the bounded drain at quiescence, and the archived evaluator
bundle. D-level evidence only: no benchmark, no model, no deployed service.
"""

import json
import os
from datetime import datetime, timedelta, timezone
from pathlib import Path
import sys
import tempfile
import unittest

from peer_swarm import config as config_module
from peer_swarm import worker as worker_module
from peer_swarm.adapters.mls_bench import MlsBenchAdapter
from peer_swarm.evaluator import Evaluator
from peer_swarm.scheduler import Scheduler

from core.test_peer_runner_scheduler import (FakeNative, FakeProvisioner, Farm, SCAFFOLD_FILE,
                                             SCAFFOLD_KERNEL, plan_document)

FIXTURES = Path(__file__).resolve().parents[1] / "fixtures" / "peer-evaluator"
HARNESS = FIXTURES / "harness.py"

# One extra work line inside the adapter's editable region; derived from the scaffold so the
# expected score is computed from the same bytes the harness counts.
EDITED = SCAFFOLD_KERNEL.replace("    work = 3\n", "    work = 3\n    work = 4\n")
ALLOWED = {"src/kernel.py": [[7, 10]]}


def evaluator_config(behavior="throughput", **overrides):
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
            "editSurface": {"allowedLineRanges": dict(ALLOWED),
                            "allowedNewFiles": ["src/extra*.py"]},
        },
    }
    for key, value in overrides.items():
        config[key] = {**config[key], **value} if isinstance(config.get(key), dict) else value
    return config


class Clock:
    """A trial clock that only moves when the scheduler sleeps."""

    def __init__(self, start=None):
        self.now = start or datetime.now(timezone.utc)

    def __call__(self):
        return self.now

    def advance(self, seconds):
        self.now = self.now + timedelta(seconds=seconds)


class EvaluatorWiringTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.work = self.root / "work"
        self.work.mkdir(mode=0o700)
        self.archive = self.root / "archive"
        self.archive.mkdir(mode=0o700)
        self.state = self.work / ".peer-trial"
        self.bearer = self.root / "bearer"
        self.bearer.write_text("token\n", encoding="utf-8")
        os.chmod(self.bearer, 0o600)
        self.store = self.root / "evaluator-store"
        self.store.mkdir(mode=0o700)
        self.config_path = self.root / "evaluator-config.json"
        self.config_document = evaluator_config()
        self.config_path.write_text(json.dumps(self.config_document), encoding="utf-8")
        os.chmod(self.config_path, 0o600)

    # -- fixtures -------------------------------------------------------------------------

    def declaration(self, config=None):
        return {"adapter": "mls-bench", "version": 1,
                "configSha256": config_module.config_hash(config or self.config_document)}

    def evaluator(self, *, name="store", config=None):
        settings = config or self.config_document
        root = self.store / name if name else self.store
        root.mkdir(mode=0o700, parents=True, exist_ok=True)
        return Evaluator(root, config=settings,
                         adapter=MlsBenchAdapter(settings["adapterConfig"]),
                         config_path=str(self.config_path))

    def scheduler(self, document, farm, *, evaluator=None, clock=None, poll_seconds=0,
                  sleep=None):
        plan_path = self.work / "plan.json"
        plan_path.write_text(json.dumps(document) + "\n", encoding="utf-8")
        os.chmod(plan_path, 0o600)
        return Scheduler(
            plan_path=plan_path, state_dir=self.state, launch_id="launch-1",
            control_plane_url="http://127.0.0.1:9", bearer_file=str(self.bearer),
            archive_dir=self.archive, native=FakeNative(), supervisor=farm,
            provisioner=FakeProvisioner(self.work), poll_seconds=poll_seconds,
            sleep=sleep or (lambda _seconds: None), clock=clock, evaluator=evaluator)

    @staticmethod
    def events(records):
        return [record.get("event") for record in records]

    def journal(self):
        return [json.loads(line) for line in
                (self.state / "journal.v1.jsonl").read_text(encoding="utf-8").splitlines()
                if line.strip()]

    def summary(self):
        return json.loads((self.state / "captures" / "trial-summary.json")
                          .read_text(encoding="utf-8"))

    def submit_from_worker(self, evaluator, *, run_id, member_id, request_id,
                           text=EDITED):
        """What a Worker does: edit its own worktree, then submit through the bound entry."""
        worktree = self.work / "worktrees" / member_id
        (worktree / SCAFFOLD_FILE).write_text(text, encoding="utf-8")
        worker_module.write_binding(
            worktree, trial_id="trial-16", run_id=run_id, member_id=member_id,
            root=str(evaluator.root), config=evaluator.config_path)
        identity = worker_module.identity(worktree=str(worktree))
        self.assertEqual(identity["memberId"], member_id)
        client = worker_module.client(identity)
        return worker_module.submit(client, files=[SCAFFOLD_FILE], request_id=request_id,
                                    trial_id=identity["trialId"], run_id=identity["runId"],
                                    member_id=identity["memberId"])

    # -- the live failure ------------------------------------------------------------------

    def test_the_trial_registers_binds_its_run_and_archives_a_score(self):
        document = plan_document(self.work, 1, max_workers=1, controller_limit=1,
                                 evaluator=self.declaration())
        evaluator = self.evaluator()
        farm = Farm(finish_after=3)
        submitted = []

        def on_observe(slot, observation):
            # The second observation: the scheduler has already recorded this Run's binding on the
            # first poll, which is exactly the ordering a live Worker sees.
            if submitted or observation.get("phase") != "running":
                return
            if observation.get("runId") and len(submitted) == 0 and farm.seen(slot) >= 2:
                submitted.append(self.submit_from_worker(
                    evaluator, run_id=observation["runId"], member_id="peer-00",
                    request_id="request-1"))

        farm.on_observe = on_observe
        result = self.scheduler(document, farm, evaluator=evaluator).run()

        self.assertEqual(result["state"], "archived")
        self.assertEqual(len(submitted), 1, "the Worker submission never happened")
        self.assertEqual(submitted[0]["state"], "queued")
        codes = [gap["code"] for gap in result["gaps"]]
        self.assertNotIn("evaluator_registration_failed", codes)
        self.assertNotIn("evaluator_capture_failed", codes)
        self.assertNotIn("evaluator_run_unbound", codes)

        records = self.journal()
        events = self.events(records)
        self.assertIn("evaluator_baseline_prepared", events)
        self.assertIn("evaluator_trial_registered", events)
        self.assertIn("evaluator_run_bound", events)
        self.assertIn("evaluator_drained", events)
        self.assertIn("evaluator_summary_captured", events)
        bound = [record for record in records
                 if record.get("event") == "evaluator_run_bound"][0]
        self.assertEqual(bound["details"]["runId"], "run-slot-00")
        self.assertEqual(bound["details"]["members"], ["peer-00"])

        # The store holds the binding the Worker submitted under, and the trial-level cutoff.
        bindings = json.loads((evaluator.root / "bindings.json").read_text(encoding="utf-8"))
        self.assertEqual(bindings["runs"], {"run-slot-00": ["peer-00"]})
        trial = json.loads((evaluator.root / "trial.json").read_text(encoding="utf-8"))
        self.assertEqual(trial["trialId"], "trial-16")
        self.assertEqual(trial["cutoffAt"], plan_deadline(document))

        archived = self.summary()["evaluator"]
        self.assertEqual(archived["trial"]["trialId"], "trial-16")
        self.assertEqual(archived["runs"], {"run-slot-00": ["peer-00"]})
        rows = archived["submissions"]
        self.assertEqual([row["state"] for row in rows], ["finished"])
        self.assertEqual(rows[0]["outcome"], "valid")
        # The score comes from the harness counting the submitted bytes, not from a Worker claim.
        self.assertEqual(rows[0]["score"], float(EDITED.count("work")))
        self.assertTrue(rows[0]["eligible"])
        # A Worker-facing projection never carries the raw harness text or process evidence.
        self.assertNotIn("process", json.dumps(archived["submissions"]))

    def test_a_trial_that_ends_at_its_cutoff_records_the_cutoff_in_the_store(self):
        document = plan_document(self.work, 1, max_workers=1, controller_limit=1,
                                 evaluator=self.declaration())
        evaluator = self.evaluator()
        farm = Farm(finish_after=10_000)
        marker = self.state / "stop.v1.json"
        marker.parent.mkdir(mode=0o700, exist_ok=True)
        marker.write_text(json.dumps({"reason": "operator", "requestedAt":
                                      datetime.now(timezone.utc).isoformat()}),
                          encoding="utf-8")
        result = self.scheduler(document, farm, evaluator=evaluator).run()
        # A stop marker ends the trial before any slot is admitted: no Run, but the trial is
        # registered, so the cutoff is recorded once instead of refusing `trial_unknown`.
        self.assertEqual(result["state"], "archived")
        self.assertEqual(farm.started, [])
        self.assertIn("evaluator_cutoff_recorded", self.events(self.journal()))
        cutoffs = json.loads((evaluator.root / "cutoff.json").read_text(encoding="utf-8"))
        self.assertEqual(cutoffs["trial"]["reason"], "operator")
        archived = self.summary()["evaluator"]
        self.assertEqual(archived["submissions"], [])

    def test_a_slot_watchdog_records_a_member_scoped_cutoff(self):
        document = plan_document(self.work, 1, max_workers=1, controller_limit=1,
                                 evaluator=self.declaration())
        document["limits"]["startupTimeoutMs"] = 1_000
        document["limits"]["perWorkerDurationMs"] = 1_000
        document["limits"]["stopGraceMs"] = 0
        document["limits"]["evaluatorDrainMs"] = 1_000
        evaluator = self.evaluator()
        clock = Clock()
        farm = Farm(finish_after=10_000, clock=clock)
        result = self.scheduler(document, farm, evaluator=evaluator, clock=clock,
                                poll_seconds=5, sleep=clock.advance).run()
        self.assertEqual(result["state"], "archived")
        cutoffs = json.loads((evaluator.root / "cutoff.json").read_text(encoding="utf-8"))
        self.assertIn("peer-00", cutoffs["members"])
        self.assertEqual(cutoffs["members"]["peer-00"]["reason"], "watchdog")
        self.assertIsNone(cutoffs["trial"])

    def test_two_runs_of_one_trial_are_bound_separately(self):
        # Board OFF: one Run per peer, admitted as two waves; both members must be able to submit.
        document = plan_document(self.work, 2, max_workers=1, controller_limit=1,
                                 evaluator=self.declaration())
        evaluator = self.evaluator()
        farm = Farm(finish_after=3)
        submitted = []

        def on_observe(slot, observation):
            if observation.get("phase") != "running" or not observation.get("runId"):
                return
            if farm.seen(slot) < 2:
                return
            member = "peer-%02d" % int(slot.split("-")[-1])
            if any(row["memberId"] == member for row in submitted):
                return
            submitted.append(self.submit_from_worker(
                evaluator, run_id=observation["runId"], member_id=member,
                request_id="request-" + member))

        farm.on_observe = on_observe
        result = self.scheduler(document, farm, evaluator=evaluator).run()
        self.assertEqual(result["state"], "archived")
        self.assertEqual(sorted(row["memberId"] for row in submitted), ["peer-00", "peer-01"])
        bindings = json.loads((evaluator.root / "bindings.json").read_text(encoding="utf-8"))
        self.assertEqual(sorted(bindings["runs"]), ["run-slot-00", "run-slot-01"])
        archived = self.summary()["evaluator"]
        self.assertEqual(sorted(row["memberId"] for row in archived["submissions"]),
                         ["peer-00", "peer-01"])
        self.assertTrue(all(row["state"] == "finished" for row in archived["submissions"]))

    def test_a_registration_that_cannot_be_made_is_a_gap_not_a_trial_failure(self):
        document = plan_document(self.work, 1, max_workers=1, controller_limit=1,
                                 evaluator=self.declaration())
        # A scaffold sha that is not a commit in the plan's repository: the pinned baseline
        # cannot be materialized, so the store is never registered. The trial still runs.
        document["baseline"]["scaffoldSha"] = "0" * 40
        evaluator = self.evaluator()
        result = self.scheduler(document, Farm(finish_after=2), evaluator=evaluator).run()
        self.assertEqual(result["state"], "archived")
        gaps = [gap for gap in result["gaps"] if gap["code"] == "evaluator_registration_failed"]
        self.assertEqual([gap["detail"] for gap in gaps], ["peer_provision_failed"])
        self.assertFalse((evaluator.root / "trial.json").exists())
        self.assertFalse((self.state / "evaluation.v1.json").exists())
        self.assertFalse((self.state / "captures" / "evaluator-summary.json").exists())
        events = self.events(self.journal())
        self.assertIn("evaluator_registration_failed", events)
        self.assertNotIn("evaluator_summary_captured", events)

    def test_a_declared_evaluator_with_no_handle_is_still_only_a_gap(self):
        document = plan_document(self.work, 1, max_workers=1, controller_limit=1,
                                 evaluator=self.declaration())
        result = self.scheduler(document, Farm(finish_after=2)).run()
        self.assertEqual(result["state"], "archived")
        self.assertIn("evaluator_unconfigured", [gap["code"] for gap in result["gaps"]])
        self.assertNotIn("evaluator_trial_registered", self.events(self.journal()))


def plan_deadline(document):
    return document["limits"]["trialDeadlineAt"]


if __name__ == "__main__":
    unittest.main()
