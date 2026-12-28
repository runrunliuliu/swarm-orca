"""`rolling_generation_v1`: one slot, one worktree per member, generations rotated inside it.

Issue #606 / M1a. The D-level acceptance is exercised end to end: the real `Scheduler` drives a
real `Controller` per slot (spawned by the farm's `start`, exactly where `terminal create
--controller` would put it), against scripted native receipts and real git worktrees cloned from
a local bare origin — so `git fetch origin` / `checkout --detach origin/main` / `clean -ffdx`
in the rotation are the real commands, not fakes.

The clock is the controller test's `Clock`: it only moves when a controller or the scheduler
sleeps, so a 4 s generation is a handful of poll iterations, not seconds of wall time. The
scheduler's sleep advances that same clock, which keeps `teardown.await_release`'s grace
window honest after the controller has already exited.
"""

import json
import os
from datetime import timedelta
from pathlib import Path
import subprocess
import tempfile
import threading
import unittest
from unittest import mock

from peer_swarm import capture as capture_module
from peer_swarm import plan as plan_module
from peer_swarm import scheduler as scheduler_module
from peer_swarm.controller import Controller
from peer_swarm.controller_state import INTENTS, SLOT_LOG, fold
from peer_swarm.errors import Refusal
from peer_swarm.journal import AppendLog
from peer_swarm.native import NativeOutcomeUnknown
from peer_swarm.scheduler import Scheduler

from core.test_peer_runner_controller import Clock, FakeNative as ControllerNative
from core.test_peer_runner_scheduler import FakeEvaluator, git_head, init_repo, sha

GIT_ENV = {"GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@e",
           "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@e",
           "PATH": os.environ.get("PATH", "")}


def git(*args, cwd):
    return subprocess.run(["git"] + list(args), cwd=str(cwd), check=True,
                          stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                          env=dict(GIT_ENV)).stdout.decode().strip()


class RollingNative(ControllerNative):
    """`FakeNative` whose `worker-start` mints a fresh Dispatch per generation.

    Every successful start also writes `gen-<n>-work.txt` into the member's worktree — the
    "worker produced a diff" half of the rotation the capture step must preserve as evidence.
    """

    def __init__(self, *, members=2, board=True, grant_deadline=None):
        super().__init__(board=board, members=members)
        self.seq = {}
        self.attempts = []
        self.dispatches = []
        self.grant_deadline = grant_deadline
        self.fail_start = {}       # (member, generation) -> "not_ready" | "refuse" | "unknown"
        self.stop_unproven = set()  # dispatchIds whose worker-stop never settles
        self.dirty = True

    def grant_show(self, grant):
        return {"state": {"valid": True},
                "grant": {"objectiveText": "optimise the kernel",
                          "maxWorkers": self.members,
                          "deadline": self.grant_deadline,
                          "boardConfig": {"schemaVersion": 2, "boardEnabled": self.board,
                                          "membershipPolicy": "rolling_generation_v1"}},
                "run": self.bound_run}

    def worker_start(self, *, prompt, worktree, agent, run, member, title, model=None,
                     effort=None, backend_variant=None):
        n = self.seq.get(member, 0) + 1
        self.seq[member] = n
        self.attempts.append((member, n))
        mode = self.fail_start.get((member, n))
        if mode == "unknown":
            raise NativeOutcomeUnknown("peer_native_outcome_unknown", member=member)
        if mode == "refuse":
            raise Refusal("worker_start_failed", member=member)
        dispatch = "d-%s-g%d" % (member, n)
        task = "t-%s-g%d" % (member, n)
        if mode == "not_ready":
            self.unreleased_assets.add(dispatch)
            return {"runId": run, "taskId": task, "dispatchId": dispatch,
                    "state": "not_ready", "lastError": "agent did not report ready"}
        self.worker_starts.append(member)
        self.worker_prompts.append(prompt)
        self.worker_worktrees.append(worktree)
        self.worker_launches.append({"agent": agent, "model": model, "effort": effort,
                                     "backendVariant": backend_variant})
        self.dispatches.append({"memberId": member, "generation": n,
                                "dispatchId": dispatch, "taskId": task,
                                "worktree": worktree})
        self.events.append("start:%s:g%d" % (member, n))
        if self.dirty:
            path = worktree.split(":", 1)[1] if worktree.startswith("path:") else worktree
            Path(path, "gen-%d-work.txt" % n).write_text(
                "generation %d output\n" % n, encoding="utf-8")
        selection = {"agent": agent, "model": model, "effort": effort}
        if backend_variant:
            selection["backendVariant"] = backend_variant
        effective = dict(selection)
        if mode == "unproven":
            # `ready`, but the runtime's effective launch disagrees with the plan's pin —
            # the receipt verdict is `unproven`, which is what `launch_unproven` freezes on.
            effective["model"] = "runtime-chosen"
        return {"runId": run, "taskId": task, "dispatchId": dispatch, "state": "ready",
                "launch": {"requested": selection, "effective": effective}}

    def worker_stop(self, dispatch):
        if dispatch in self.stop_unproven:
            self.stops.append(dispatch)
            self.events.append("stop:%s" % dispatch)
            return {"dispatchId": dispatch, "state": "running", "lastError": None}
        return super().worker_stop(dispatch)

    def starts_for(self, member):
        return [row for row in self.dispatches if row["memberId"] == member]


class RollingFarm:
    """The supervisor seam with a *real* controller behind it.

    `start` is where `terminal create --controller` would put the wrapper process; here it is a
    daemon thread running `Controller.load().run()` against the same fake native and clock, so
    the slot log, intents file and fold facts are all the production shapes.
    """

    def __init__(self, native, clock):
        self.native = native
        self.clock = clock
        self.slot_dirs = {}
        self.results = {}
        self.errors = {}
        self.threads = []
        self.reclaims = []
        self.on_observe = None

    def start(self, *, assignment, assignment_path, worktree_selector, title):
        slot = assignment["slotId"]
        self.slot_dirs[slot] = Path(assignment["slotDir"])

        def run():
            try:
                # `max_release_wait` is counted on the shared fake clock, whose seconds are
                # nearly free: the scheduler's capture step does real git work between seeing
                # `awaiting_release` and writing the release intent, so the wait window must
                # span far more fake seconds than the plan's 90s grace to cover real time.
                self.results[slot] = Controller(
                    assignment_path, native=self.native, clock=self.clock,
                    sleep=self.clock.sleep, max_release_wait=60000).load().run()
            except Exception as error:  # a controller crash is evidence, not a hang
                self.errors[slot] = repr(error)

        thread = threading.Thread(target=run, daemon=True)
        thread.start()
        self.threads.append(thread)
        return {"terminal": "term-" + slot, "wrapper": "/fake/wrapper",
                "wrapperSha256": "0" * 64, "startedAt": self.clock().isoformat()}

    def _intents(self, slot):
        return AppendLog(self.slot_dirs[slot] / INTENTS, clock=self.clock)

    def observe(self, slot):
        log = AppendLog(self.slot_dirs[slot] / SLOT_LOG, clock=self.clock)
        records = log.read()
        facts = fold(records)
        facts["records"] = len(records)
        if self.on_observe is not None:
            self.on_observe(slot, facts)
        return facts

    def request_cutoff(self, slot, *, reason, member_id=None):
        return self._intents(slot).append(
            {"intent": "cutoff", "reason": reason, "memberId": member_id,
             "schemaVersion": 1})

    def request_release(self, slot):
        return self._intents(slot).append({"intent": "release", "schemaVersion": 1})

    def request_respawn(self, slot, *, member_id, generation):
        return self._intents(slot).append(
            {"intent": "generation_release_and_respawn", "memberId": member_id,
             "generation": generation, "schemaVersion": 1})

    def request_freeze(self, slot, *, member_id, generation, reason):
        return self._intents(slot).append(
            {"intent": "generation_freeze", "memberId": member_id,
             "generation": generation, "reason": reason, "schemaVersion": 1})

    def request_rotate(self, slot, *, member_id, generation, reason):
        return self._intents(slot).append(
            {"intent": "generation_rotate", "memberId": member_id,
             "generation": generation, "reason": reason, "schemaVersion": 1})

    def reclaim(self, slot, *, terminal=None):
        self.reclaims.append((slot, terminal))
        return {"terminal": terminal, "ptyKilled": True,
                "observedAt": self.clock().isoformat()}

    def join(self):
        for thread in self.threads:
            thread.join(timeout=30)


class SchedulerNative:
    """The scheduler-side native: grant reads and the board export capture makes."""

    def grant_show(self, grant):
        return {"state": {"valid": True}, "grant": {}, "run": None}

    def board_export(self, run_id, **kwargs):
        return {"pages": {"posts": [], "accesses": []}, "gaps": [],
                "snapshot": None, "final": True}


class OriginProvisioner:
    """Clones each member's worktree from a real bare origin, so `git fetch origin` works."""

    def __init__(self, origin, work):
        self.origin = Path(origin)
        self.work = Path(work)
        self.calls = 0

    def verify_baseline(self, base_sha, scaffold_sha):
        return {"repo": str(self.origin)}

    def provision(self, members, *, scaffold_sha):
        self.calls += 1
        rows = []
        for member in members:
            path = self.work / ("wt-" + member["memberId"])
            subprocess.run(["git", "clone", "-q", str(self.origin), str(path)],
                           check=True, env=dict(GIT_ENV),
                           stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            rows.append({"memberId": member["memberId"], "group": member["group"],
                         "path": str(path), "selector": "path:" + str(path),
                         "head": scaffold_sha, "state": "created",
                         "manifestSha256": "0" * 64})
        return {"worktrees": rows, "manifest": {"sha256": "0" * 64, "entries": 1},
                "root": str(self.work)}


class RollingFixture:
    """Shared rolling-trial fixture, mixin-only so subclasses don't inherit its tests.

    `test_peer_m1b_closeout` reuses this setup for its own scenario; keeping the fixture
    off `unittest.TestCase` means a subclass gets the helpers without re-running this
    module's test methods under a different plan.
    """

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.work = self.root / "work"
        self.work.mkdir(mode=0o700)
        self.archive = self.root / "archive"
        self.archive.mkdir(mode=0o700)
        self.state = self.work / ".peer-trial"
        self.clock = Clock()
        self._origin()

    # -- fixtures -------------------------------------------------------------------------

    def _origin(self):
        """A bare origin plus the scaffold commit every worktree clones."""
        self.seed = self.work / "seed"
        init_repo(self.seed, files={"README.md": "scaffold\n"})
        # The rotation resets onto `origin/<mainBranch>`; with `integration` disabled the
        # branch is `main`, so the fixture origin must actually have one (`git init`'s
        # default here is `master`).
        git("branch", "-m", "main", cwd=self.seed)
        self.scaffold_sha = git_head(self.seed)
        self.origin = self.work / "origin.git"
        subprocess.run(["git", "clone", "-q", "--bare", str(self.seed),
                        str(self.origin)], check=True, env=dict(GIT_ENV),
                       stdout=subprocess.PIPE, stderr=subprocess.PIPE)

    def grant_file(self, *, members=2, deadline=None):
        document = {"schemaVersion": 1, "kind": "start_grant",
                    "grantId": "grant-roll",
                    "objectiveText": "optimise the kernel",
                    "maxWorkers": members,
                    "deadline": deadline or (
                        self.clock.now + timedelta(hours=3)).isoformat(),
                    "boardConfig": {"schemaVersion": 2, "boardEnabled": True,
                                    "membershipPolicy": "rolling_generation_v1"}}
        target = self.root / "grant-roll.json"
        target.write_text(json.dumps(document) + "\n", encoding="utf-8")
        os.chmod(target, 0o600)
        return {"path": str(target), "sha256": sha(target.read_text(encoding="utf-8"))}

    def plan_document(self, *, members=2, max_gen=3, per_gen_ms=4000, cooldown_ms=0,
                      member_ids=None):
        prompt = "Optimise the kernel."
        member_ids = member_ids or ["peer-%02d" % index for index in range(members)]
        grant_ref = self.grant_file(members=members)
        return {
            "schemaVersion": 2,
            "trialId": "trial-roll",
            "task": {"prompt": prompt, "promptSha256": sha(prompt)},
            "runtime": {"cli": "orca", "agent": "trae", "model": "gpt-5.4",
                        "effort": "high", "backendVariant": "standard"},
            "baseline": {"repo": str(self.seed), "baseSha": self.scaffold_sha,
                         "scaffoldSha": self.scaffold_sha},
            "members": [{"memberId": member_id, "group": "g0",
                         "order": index, "grantRef": grant_ref}
                        for index, member_id in enumerate(member_ids)],
            "limits": {"maxWorkers": members, "controllerLimit": 1,
                       "launchSkewMs": 30_000, "startupTimeoutMs": 120_000,
                       "perWorkerDurationMs": 3_600_000,
                       "trialDeadlineAt": (self.clock.now + timedelta(hours=2)).isoformat(),
                       "stopGraceMs": 30_000, "evaluatorDrainMs": 60_000},
            "budget": {"maxSubmissions": 12},
            "board": {"enabled": True},
            "lifecycle": {"mode": "rolling_generation",
                          "perGenerationDurationMs": per_gen_ms,
                          "maxGenerationsPerSlot": max_gen,
                          "retireGraceMs": 1_000,
                          "respawnCooldownMs": cooldown_ms,
                          "silenceTimeoutMs": 60_000,
                          "coldStartContextMaxBytes": 16_384},
            "evaluator": {"adapter": "mls-bench", "version": 1,
                          "configSha256": "1" * 64},
            "selection": {"direction": "maximize",
                          "tieBreak": ["earliestAccepted", "candidateSha256"]},
        }

    def write_plan(self, document):
        plan_path = self.work / "plan.json"
        plan_path.write_text(json.dumps(document) + "\n", encoding="utf-8")
        os.chmod(plan_path, 0o600)
        return plan_path


class RollingTrialTest(RollingFixture, unittest.TestCase):
    def scheduler_for(self, plan_path, native, farm, provisioner, evaluator=None):
        return Scheduler(
            plan_path=plan_path, state_dir=self.state, launch_id="launch-1",
            control_plane_url=scheduler_module.NATIVE_CONTROL_PLANE,
            bearer_file=None, archive_dir=self.archive,
            native=SchedulerNative(), supervisor=farm, provisioner=provisioner,
            evaluator=FakeEvaluator([]) if evaluator is None else evaluator,
            # The observation projection would otherwise shell out to `git diff` per member on
            # every busy poll; the projection is not what this suite asserts.
            diff_stat=lambda worktree, **kwargs: {"files": 0},
            # The scheduler shares the controller's fake clock: its sleep advances it, so
            # `teardown.await_release`'s grace window still elapses after the controller has
            # exited (a real clock would, a frozen fake one would spin forever).
            poll_seconds=0.05, sleep=lambda seconds: self.clock.sleep(seconds),
            clock=self.clock)

    def trial(self, *, members=2, max_gen=3, per_gen_ms=4000, native=None,
              on_observe=None, evaluator=None):
        """Run one whole trial; returns (summary, native, farm, scheduler)."""
        document = self.plan_document(members=members, max_gen=max_gen,
                                      per_gen_ms=per_gen_ms)
        plan_path = self.write_plan(document)
        native = native or RollingNative(members=members,
                                         grant_deadline=(
                                             self.clock.now + timedelta(hours=3)
                                         ).isoformat())
        farm = RollingFarm(native, self.clock)
        farm.on_observe = on_observe
        provisioner = OriginProvisioner(self.origin, self.work)
        scheduler = self.scheduler_for(plan_path, native, farm, provisioner,
                                       evaluator=evaluator)
        result = scheduler.run()
        farm.join()
        return result, native, farm, scheduler, provisioner

    # -- evidence helpers ---------------------------------------------------------------

    def slot_records(self, farm, slot="slot-00"):
        return AppendLog(farm.slot_dirs[slot] / SLOT_LOG).read()

    def slot_events(self, farm, slot="slot-00"):
        return [record.get("event") for record in self.slot_records(farm, slot)]

    def journal_events(self, scheduler):
        return [record.get("event") for record in scheduler.journal.records()]

    def generations_dir(self, member_id, generation, slot="slot-00"):
        return (self.state / "generations" / slot / member_id
                / ("gen-%d" % generation))

    # -- tests ----------------------------------------------------------------------------

    def test_three_generations_rotate_inside_one_worktree(self):
        result, native, farm, scheduler, provisioner = self.trial(members=2, max_gen=3)
        self.assertEqual(result["state"], "archived", result)
        self.assertFalse(farm.errors)

        # One provision, one slot, one Run; every generation reused the same worktree.
        self.assertEqual(provisioner.calls, 1)
        self.assertEqual(len(farm.slot_dirs), 1)
        for member_id in ("peer-00", "peer-01"):
            starts = native.starts_for(member_id)
            self.assertEqual([row["generation"] for row in starts], [1, 2, 3])
            self.assertEqual(len({row["dispatchId"] for row in starts}), 3)
            self.assertEqual(len({row["worktree"] for row in starts}), 1)
            # The evaluator binding is rewritten before every generation+1 start: the
            # rotation's `git clean -ffdx` removed the generation's work, and the binding
            # must be handed over again exactly as the initial dispatch did.
            worktree = starts[0]["worktree"]
            self.assertTrue(worktree.startswith("path:"))
        binding_writes = [record for record in self.slot_records(farm)
                          if record.get("event") == "evaluator_binding_written"]
        self.assertEqual(len(binding_writes), 6)  # 2 members x 3 generations

        # Per-generation evidence bundles exist for all six rotations' worth of captures.
        for member_id in ("peer-00", "peer-01"):
            for generation in (1, 2, 3):
                bundle = self.generations_dir(member_id, generation)
                self.assertTrue((bundle / "capture.json").is_file(), bundle)
                self.assertTrue((bundle / "git" / "diff.patch").is_file())
                self.assertIn("gen-%d-work.txt" % generation,
                              (bundle / "git" / "untracked.json").read_text())

        # The slot log tells the rotation story per member.
        events = self.slot_events(farm)
        for member_id in ("peer-00", "peer-01"):
            self.assertEqual(
                [record.get("details", {}).get("generation")
                 for record in self.slot_records(farm)
                 if record.get("event") == "worker_started"
                 and record.get("details", {}).get("memberId") == member_id],
                [1, 2, 3])
            self.assertIn("generation_awaiting_capture", events)
            self.assertIn("generation_released", events)
            self.assertIn("generation_retired", events)
        self.assertIn("generation_respawn_intent", self.journal_events(scheduler))
        self.assertIn("generation_captured", self.journal_events(scheduler))
        self.assertIn("generation_reset", self.journal_events(scheduler))

        # Every generation's Dispatch was released exactly once; the Run retired once.
        self.assertEqual(sorted(native.releases),
                         sorted(row["dispatchId"] for row in native.dispatches))
        self.assertEqual(len(native.retires), 1)

        # The final generation's reset left each worktree clean at the scaffold commit.
        for member_id in ("peer-00", "peer-01"):
            worktree = self.work / ("wt-" + member_id)
            self.assertEqual(git("status", "--porcelain=v1", cwd=worktree), "")
            self.assertEqual(git("rev-parse", "HEAD", cwd=worktree),
                             self.scaffold_sha)

        # Concurrency bound: the reservation peak never exceeded the two planned members.
        from peer_swarm.journal import peak_workers
        peak, _ = peak_workers(scheduler.journal.records())
        self.assertLessEqual(peak, 2)

    def test_capture_failure_freezes_only_the_faulted_member(self):
        document = self.plan_document(members=2, max_gen=2)
        plan_path = self.write_plan(document)
        native = RollingNative(members=2, grant_deadline=(
            self.clock.now + timedelta(hours=3)).isoformat())
        farm = RollingFarm(native, self.clock)
        provisioner = OriginProvisioner(self.origin, self.work)
        scheduler = self.scheduler_for(plan_path, native, farm, provisioner)

        real_evidence = capture_module.git_evidence
        victim = self.work / "wt-peer-00"

        def flaky(worktree, **kwargs):
            if Path(worktree) == victim:
                raise RuntimeError("simulated capture failure")
            return real_evidence(worktree, **kwargs)

        with mock.patch.object(capture_module, "git_evidence", side_effect=flaky):
            result = scheduler.run()
        farm.join()

        self.assertEqual(result["state"], "archived", result)
        self.assertFalse(farm.errors)

        # peer-00 froze at generation 1; peer-01 rotated to the generation cap.
        frozen = [record.get("details", {}) for record in self.slot_records(farm)
                  if record.get("event") == "generation_frozen"]
        self.assertEqual(len(frozen), 1)
        self.assertEqual(frozen[0]["memberId"], "peer-00")
        self.assertEqual(frozen[0]["generation"], 1)
        self.assertEqual(frozen[0]["reason"], "code_capture_failed")
        self.assertEqual([row["generation"] for row in native.starts_for("peer-00")], [1])
        self.assertEqual([row["generation"] for row in native.starts_for("peer-01")], [1, 2])
        self.assertTrue(any(gap.get("code") == "generation_frozen"
                            and gap.get("memberId") == "peer-00"
                            for gap in scheduler.gaps))
        # The frozen member's settled Dispatch was still released at Run end — frozen is not
        # abandoned — and the healthy member's two Dispatches rotated normally.
        self.assertIn("d-peer-00-g1", list(native.releases))
        self.assertEqual(len(native.retires), 1)

        # Red line: a failed capture means *no* clean and *no* rotate for the faulted slot —
        # its generation-1 output is still sitting in the worktree, while the healthy
        # member's resets really did run (its tree is clean at the remote head).
        self.assertTrue((victim / "gen-1-work.txt").is_file())
        healthy = self.work / "wt-peer-01"
        self.assertFalse((healthy / "gen-1-work.txt").exists())
        self.assertEqual(git("status", "--porcelain=v1", cwd=healthy), "")

    def test_worktree_reset_failure_freezes_only_the_faulted_member(self):
        document = self.plan_document(members=2, max_gen=2)
        plan_path = self.write_plan(document)
        native = RollingNative(members=2, grant_deadline=(
            self.clock.now + timedelta(hours=3)).isoformat())
        farm = RollingFarm(native, self.clock)
        provisioner = OriginProvisioner(self.origin, self.work)
        scheduler = self.scheduler_for(plan_path, native, farm, provisioner)

        real_reset = capture_module.reset_worktree
        victim = self.work / "wt-peer-00"

        def flaky_reset(worktree, **kwargs):
            if Path(str(worktree)).resolve() == victim.resolve() \
                    or str(worktree).endswith("wt-peer-00"):
                return {"ok": False, "step": "clean", "results": {}}
            return real_reset(worktree, **kwargs)

        with mock.patch.object(capture_module, "reset_worktree",
                               side_effect=flaky_reset):
            result = scheduler.run()
        farm.join()

        self.assertEqual(result["state"], "archived", result)
        self.assertFalse(farm.errors)

        frozen = [record.get("details", {}) for record in self.slot_records(farm)
                  if record.get("event") == "generation_frozen"]
        self.assertEqual(len(frozen), 1)
        self.assertEqual(frozen[0]["memberId"], "peer-00")
        self.assertEqual(frozen[0]["generation"], 1)
        self.assertEqual(frozen[0]["reason"], "worktree_reset_failed")
        self.assertEqual([row["generation"] for row in native.starts_for("peer-00")], [1])
        self.assertEqual([row["generation"] for row in native.starts_for("peer-01")], [1, 2])
        # No respawn intent was ever sent for the faulted member; the freeze intent was.
        journal_rows = [(record.get("event"), record.get("details", {}))
                        for record in scheduler.journal.records()
                        if record.get("event") in ("generation_respawn_intent",
                                                   "generation_freeze_intent")]
        self.assertNotIn(("peer-00", 2), [
            (details.get("memberId"), details.get("generation"))
            for event, details in journal_rows if event == "generation_respawn_intent"])
        self.assertIn(("peer-00", 1), [
            (details.get("memberId"), details.get("generation"))
            for event, details in journal_rows if event == "generation_freeze_intent"])
        self.assertTrue(any(gap.get("code") == "generation_frozen"
                            and gap.get("memberId") == "peer-00"
                            for gap in scheduler.gaps))

    def test_second_generation_start_failure_freezes_only_that_member(self):
        native = RollingNative(members=2, grant_deadline=(
            self.clock.now + timedelta(hours=3)).isoformat())
        native.fail_start[("peer-00", 2)] = "not_ready"
        result, native, farm, scheduler, _ = self.trial(
            members=2, max_gen=2, native=native)
        self.assertEqual(result["state"], "archived", result)
        self.assertFalse(farm.errors)

        frozen = [record.get("details", {}) for record in self.slot_records(farm)
                  if record.get("event") == "generation_frozen"]
        self.assertEqual(len(frozen), 1)
        self.assertEqual(frozen[0]["memberId"], "peer-00")
        self.assertEqual(frozen[0]["generation"], 2)
        self.assertEqual(frozen[0]["reason"], "not_ready")
        self.assertEqual([row["generation"] for row in native.starts_for("peer-00")], [1])
        self.assertEqual([row["generation"] for row in native.starts_for("peer-01")], [1, 2])
        # The failed start's own Dispatch was released like any other settled resource.
        self.assertIn("d-peer-00-g2", list(native.releases))

    def test_second_generation_launch_unproven_freezes_only_that_member(self):
        native = RollingNative(members=2, grant_deadline=(
            self.clock.now + timedelta(hours=3)).isoformat())
        native.fail_start[("peer-00", 2)] = "unproven"
        result, native, farm, scheduler, _ = self.trial(
            members=2, max_gen=2, native=native)
        self.assertEqual(result["state"], "archived", result)
        self.assertFalse(farm.errors)

        # peer-00's generation-2 Dispatch was created `ready` but its launch receipt could
        # not be proven: the member froze alone, its unproven Dispatch was still stopped
        # and released through the normal path, and peer-01 kept rotating to the cap.
        frozen = [record.get("details", {}) for record in self.slot_records(farm)
                  if record.get("event") == "generation_frozen"]
        self.assertEqual(len(frozen), 1)
        self.assertEqual(frozen[0]["memberId"], "peer-00")
        self.assertEqual(frozen[0]["generation"], 2)
        self.assertEqual(frozen[0]["reason"], "launch_unproven")
        self.assertIn("launch_unproven", self.slot_events(farm))
        # Generation 2's Dispatch *was* created (`ready`) — it is the launch claim that is
        # unproven — so the member's dispatch list shows it; what is missing is generation 3.
        self.assertEqual([row["generation"] for row in native.starts_for("peer-00")], [1, 2])
        self.assertEqual([row["generation"] for row in native.starts_for("peer-01")], [1, 2])
        self.assertIn("d-peer-00-g2", list(native.releases))
        self.assertEqual(len(native.retires), 1)

    def test_unproven_stop_freezes_the_member_and_keeps_the_run_unresolved(self):
        native = RollingNative(members=2, grant_deadline=(
            self.clock.now + timedelta(hours=3)).isoformat())
        native.stop_unproven.add("d-peer-00-g2")
        result, native, farm, scheduler, _ = self.trial(
            members=2, max_gen=2, native=native)

        # peer-01 completed both generations; peer-00's generation-2 stop could not be proven,
        # so the member froze in place and the Run honestly reports unresolved — the healthy
        # peer was never dragged down with it.
        self.assertEqual(result["state"], "released", result)
        self.assertEqual([row["generation"] for row in native.starts_for("peer-01")], [1, 2])
        frozen = [record.get("details", {}) for record in self.slot_records(farm)
                  if record.get("event") == "generation_frozen"]
        self.assertTrue(any(row["memberId"] == "peer-00" for row in frozen), frozen)
        self.assertTrue(any(record.get("event") == "worker_stop_unknown"
                            and record.get("details", {}).get("memberId") == "peer-00"
                            for record in self.slot_records(farm)))
        # The unproven Dispatch was never released and the reservation was kept.
        self.assertNotIn("d-peer-00-g2", list(native.releases))
        self.assertTrue(scheduler.journal.records())

    def test_a_late_replayed_worker_done_cannot_kill_the_live_generation(self):
        native = RollingNative(members=1, grant_deadline=(
            self.clock.now + timedelta(hours=3)).isoformat())
        delivered = {"gen1_done": False, "stale": False}

        def on_done(slot, observation):
            dispatches = native.dispatches
            if not delivered["gen1_done"] and any(
                    row["generation"] == 1 for row in dispatches):
                gen1 = next(row for row in dispatches if row["generation"] == 1)
                native.mail.append({
                    "deliveryId": "del-gen1",
                    "messages": [{"id": "msg-gen1", "type": "worker_done",
                                  "payload": json.dumps({
                                      "dispatchId": gen1["dispatchId"],
                                      "taskId": gen1["taskId"],
                                      "outcome": "succeeded"})}]})
                delivered["gen1_done"] = True
            elif delivered["gen1_done"] and not delivered["stale"] and any(
                    row["generation"] == 2 for row in dispatches):
                # The same settled report replays after the rotation: at-least-once mail
                # delivery must not read as generation 2 finishing early.
                gen1 = next(row for row in dispatches if row["generation"] == 1)
                native.mail.append({
                    "deliveryId": "del-stale",
                    "messages": [{"id": "msg-stale", "type": "worker_done",
                                  "payload": json.dumps({
                                      "dispatchId": gen1["dispatchId"],
                                      "taskId": gen1["taskId"],
                                      "outcome": "succeeded"})}]})
                delivered["stale"] = True

        result, native, farm, scheduler, _ = self.trial(
            members=1, max_gen=2, native=native, on_observe=on_done)
        self.assertEqual(result["state"], "archived", result)
        self.assertFalse(farm.errors)

        records = self.slot_records(farm)
        worker_dones = [record for record in records
                        if record.get("event") == "worker_done"]
        stale = [record for record in records
                 if record.get("event") == "worker_done_stale_generation"]
        self.assertEqual(len(worker_dones), 1)
        self.assertEqual(worker_dones[0]["details"]["generation"], 1)
        self.assertEqual(len(stale), 1)
        self.assertEqual(stale[0]["details"]["memberId"], "peer-00")
        # Generation 2 still ran its full duration and retired at the cap — the replay did
        # not end it early and did not freeze the slot.
        self.assertEqual([row["generation"] for row in native.starts_for("peer-00")], [1, 2])
        self.assertFalse(any(record.get("event") == "generation_frozen"
                             for record in records))

    # -- grant revalidation ---------------------------------------------------------------

    def grant_refusal(self, mutate):
        """Run one controller against a slot whose live grant `mutate` has bent."""
        assignment_path = self.build_slot_state()
        native = RollingNative(members=1, grant_deadline=(
            self.clock.now + timedelta(hours=3)).isoformat())
        real_show = native.grant_show

        def bent(grant):
            shown = real_show(grant)
            mutate(shown["grant"])
            return shown

        native.grant_show = bent
        result = Controller(assignment_path, native=native, clock=self.clock,
                            sleep=self.clock.sleep).load().run()
        failed = [record.get("details", {}) for record in self.slot_log_records(
            assignment_path) if record.get("event") == "controller_failed"]
        return result, failed

    def test_grant_deadline_before_trial_deadline_is_refused(self):
        # grant.deadline (+1h) does not cover the plan's trialDeadlineAt (+2h): later
        # generations would run past their authorization, so the controller refuses.
        result, failed = self.grant_refusal(
            lambda grant: grant.update(
                deadline=(self.clock.now + timedelta(hours=1)).isoformat()))
        self.assertEqual(result["phase"], "failed", result)
        self.assertEqual(failed[-1]["code"], "peer_grant_mismatch")
        self.assertEqual(failed[-1]["details"]["field"], "deadline")

    def test_grant_wrong_membership_policy_is_refused(self):
        result, failed = self.grant_refusal(
            lambda grant: grant["boardConfig"].update(
                membershipPolicy="fixed_roster_v1"))
        self.assertEqual(result["phase"], "failed", result)
        self.assertEqual(failed[-1]["code"], "peer_grant_mismatch")
        self.assertEqual(failed[-1]["details"]["field"],
                         "boardConfig.membershipPolicy")

    # -- restart fold ---------------------------------------------------------------------

    def build_slot_state(self, *, through="awaiting_capture"):
        """A slot log + intents for one member parked between generations.

        `through="awaiting_capture"` stops after `generation_awaiting_capture` (gen 1 settled,
        scheduler capture proven by the respawn intent already in the inbox);
        `through="released"` continues through `generation_released`, the state a restart sees
        while the respawn cooldown runs.
        """
        document = self.plan_document(members=1, member_ids=["peer-00"], max_gen=2)
        plan_path = self.write_plan(document)
        plan = plan_module.validate(json.loads(plan_path.read_text()),
                                    require_future_deadline=False)
        assignment = {
            "schemaVersion": 1, "slotId": "slot-00", "trialId": "trial-roll",
            "planSha256": plan_module.plan_hash(plan), "planFile": str(plan_path),
            "group": "g0",
            "members": [{"memberId": "peer-00", "order": 0,
                         "worktree": str(self.work / "wt-peer-00"),
                         "selector": "path:" + str(self.work / "wt-peer-00")}],
            "workingDir": str(self.work), "archiveDir": str(self.archive),
            "stateDir": str(self.state), "slotDir": str(self.state / "slots" / "slot-00"),
            "board": {"enabled": True}, "evaluator": None,
            "createdAt": self.clock.now.isoformat(),
        }
        (self.work / "wt-peer-00").mkdir(exist_ok=True)
        slot_dir = Path(assignment["slotDir"])
        slot_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        assignment_path = slot_dir / "assignment.v1.json"
        assignment_path.write_text(json.dumps(assignment) + "\n", encoding="utf-8")

        log = AppendLog(slot_dir / SLOT_LOG, clock=self.clock)
        intents = AppendLog(slot_dir / INTENTS, clock=self.clock)
        for event, details in (
                ("controller_prepared", {"slotId": "slot-00"}),
                ("grant_revalidated", {"grantId": "grant-roll",
                                       "objectiveBytes": 20}),
                ("run_created", {"runId": "run-1", "generation": 1,
                                 "effectsApplied": True}),
                ("evaluator_binding_written", {"memberId": "peer-00",
                                               "runId": "run-1"}),
                ("worker_started", {"memberId": "peer-00",
                                    "dispatchId": "d-peer-00-g1",
                                    "taskId": "t-peer-00-g1", "generation": 1,
                                    "launch": {"requested": {}, "effective": {},
                                               "verdict": "confirmed"}}),
                ("completion", {"memberId": "peer-00", "reason": "completed",
                                "outcome": "succeeded", "dispatchId": "d-peer-00-g1",
                                "generation": 1, "fence": None}),
                ("worker_stopped", {"memberId": "peer-00",
                                    "dispatchId": "d-peer-00-g1",
                                    "state": "stopped", "settled": True}),
                ("generation_awaiting_capture", {"memberId": "peer-00",
                                                 "generation": 1,
                                                 "dispatchId": "d-peer-00-g1"})):
            log.append({"event": event, "slotId": "slot-00", "details": details})
        if through == "released":
            log.append({"event": "worker_released", "slotId": "slot-00",
                        "details": {"memberId": "peer-00",
                                    "dispatchId": "d-peer-00-g1",
                                    "state": "released"}})
            log.append({"event": "generation_released", "slotId": "slot-00",
                        "details": {"memberId": "peer-00", "generation": 1,
                                    "dispatchId": "d-peer-00-g1"}})
        for generation in (1, 2):
            intents.append({"intent": "generation_release_and_respawn",
                            "memberId": "peer-00", "generation": generation,
                            "schemaVersion": 1})
        return assignment_path

    def test_restart_at_awaiting_capture_resumes_the_rotation(self):
        assignment_path = self.build_slot_state(through="awaiting_capture")
        native = RollingNative(members=1, grant_deadline=(
            self.clock.now + timedelta(hours=3)).isoformat())
        native.seq["peer-00"] = 1  # the server already minted generation 1
        controller = Controller(assignment_path, native=native, clock=self.clock,
                                sleep=self.clock.sleep).load()
        # First pass runs to awaiting_release: generation 2 rotates to the cap and the Run
        # parks for the scheduler's release intent, which never comes inside this process.
        result = controller.run()
        self.assertEqual(result["phase"], "awaiting_release", result)

        # The restart resumed exactly at the folded position: generation 1's Dispatch was
        # released once and generation 2 was dispatched once — nothing was replayed.
        self.assertEqual(native.attempts, [("peer-00", 2)])
        self.assertEqual(native.starts_for("peer-00")[0]["dispatchId"],
                         "d-peer-00-g2")
        self.assertEqual(list(native.releases),
                         ["d-peer-00-g1", "d-peer-00-g2"])
        generations = [record.get("details", {}).get("generation")
                       for record in self.slot_log_records(assignment_path)
                       if record.get("event") == "worker_started"]
        self.assertEqual(generations, [1, 2])

        # The release intent a restarted scheduler would send completes the same Run; both
        # Dispatches were already released by the rotation, so nothing is released twice.
        AppendLog(Path(assignment_path).parent / INTENTS,
                  clock=self.clock).append({"intent": "release", "schemaVersion": 1})
        result = Controller(assignment_path, native=native, clock=self.clock,
                            sleep=self.clock.sleep).load().run()
        self.assertEqual(result["phase"], "released", result)
        self.assertEqual(list(native.releases),
                         ["d-peer-00-g1", "d-peer-00-g2"])
        self.assertEqual(len(native.retires), 1)
        self.assertEqual(native.attempts, [("peer-00", 2)])

    def test_restart_after_generation_released_skips_the_release(self):
        assignment_path = self.build_slot_state(through="released")
        native = RollingNative(members=1, grant_deadline=(
            self.clock.now + timedelta(hours=3)).isoformat())
        native.seq["peer-00"] = 1
        result = Controller(assignment_path, native=native, clock=self.clock,
                            sleep=self.clock.sleep).load().run()
        self.assertEqual(result["phase"], "awaiting_release", result)

        # Generation 1 was already released before the restart: the respawn went straight to
        # generation 2, and only generation 2's Dispatch was released by the rotation —
        # d-peer-00-g1 was never released a second time.
        self.assertEqual(list(native.releases),
                         ["d-peer-00-g2"])
        self.assertEqual(native.attempts, [("peer-00", 2)])
        generations = [record.get("details", {}).get("generation")
                       for record in self.slot_log_records(assignment_path)
                       if record.get("event") == "worker_started"]
        self.assertEqual(generations, [1, 2])

    def slot_log_records(self, assignment_path):
        return AppendLog(Path(assignment_path).parent / SLOT_LOG,
                         clock=self.clock).read()


if __name__ == "__main__":
    unittest.main()
