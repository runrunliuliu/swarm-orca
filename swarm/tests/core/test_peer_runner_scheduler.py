"""Scheduler: wave reservations, lazy controllers, unknown starts, restart and archive failure.

The native side is a scripted farm: it answers with the shapes the real supervisor returns and
advances a slot from `running` to `awaiting_release` when the test says the wave is done. That keeps
these assertions about scheduling decisions (which no native call can prove) and leaves the real
CLI mapping to `test_peer_runner_native.py`.
"""

import json
import os
from datetime import datetime, timedelta, timezone
from pathlib import Path
import subprocess
import tempfile
import threading
import time
import unittest
from unittest import mock

from peer_swarm import archive as archive_module
from peer_swarm import plan as plan_module
from peer_swarm import scheduler as scheduler_module
from peer_swarm import summary as summary_module
from peer_swarm.errors import Refusal
from peer_swarm.journal import (RESERVATION_REQUESTED, open_journal)
from peer_swarm.native import NativeOutcomeUnknown
from peer_swarm.scheduler import Scheduler


def sha(text):
    return plan_module.digest(text.encode("utf-8"))


# The evaluator fixture's synthetic baseline: the same bytes the real adapter's edit surface and the
# harness are written against, so an end-to-end test edits a candidate that can actually be scored.
EVALUATOR_FIXTURE = Path(__file__).resolve().parents[1] / "fixtures" / "peer-evaluator"
SCAFFOLD_FILE = "src/kernel.py"
SCAFFOLD_KERNEL = (EVALUATOR_FIXTURE / "baseline" / SCAFFOLD_FILE).read_text(encoding="utf-8")


def grant_document(grant_id, objective="optimise the kernel", members=1, board=False):
    return {"schemaVersion": 1, "kind": "start_grant", "grantId": grant_id,
            "objectiveText": objective, "maxWorkers": members,
            "boardConfig": {"schemaVersion": 1, "boardEnabled": board}}


def write_grant(root, grant_id, *, members=1, board=False):
    target = root / ("grant-%s.json" % grant_id)
    target.write_text(json.dumps(grant_document(grant_id, members=members, board=board)) + "\n",
                      encoding="utf-8")
    os.chmod(target, 0o600)
    return {"path": str(target), "sha256": sha(target.read_text(encoding="utf-8"))}


def plan_document(root, peers, *, max_workers=4, controller_limit=2, board=False,
                  deadline=None, groups=None, evaluator=None):
    prompt = "Optimise the kernel."
    repo, head = scaffold_repo(root)
    members = []
    for index in range(peers):
        group = groups[index] if groups else "g%02d" % index
        members.append({"memberId": "peer-%02d" % index, "group": group, "order": 0,
                        "grantRef": write_grant(root, "grant-%02d" % index, board=board)})
    return {
        "schemaVersion": 1,
        "trialId": "trial-16",
        "task": {"prompt": prompt, "promptSha256": sha(prompt)},
        "runtime": {"cli": "orca", "agent": "trae", "model": "gpt-5.6-sol"},
        # A real pinned commit, because a plan that declares an evaluator makes the scheduler copy
        # this scaffold (`git archive`) and the evaluator pin it.
        "baseline": {"repo": str(repo), "baseSha": head, "scaffoldSha": head},
        "members": members,
        "limits": {"maxWorkers": max_workers, "controllerLimit": controller_limit,
                   "launchSkewMs": 30_000, "startupTimeoutMs": 120_000,
                   "perWorkerDurationMs": 900_000,
                   "trialDeadlineAt": deadline or (
                       datetime.now(timezone.utc) + timedelta(hours=1)).isoformat(),
                   "stopGraceMs": 30_000, "evaluatorDrainMs": 60_000},
        "budget": {"maxSubmissions": 12},
        "board": {"enabled": board},
        "evaluator": evaluator,
        "selection": {"direction": "maximize",
                      "tieBreak": ["earliestAccepted", "candidateSha256"]},
    }


def init_repo(path, *, files=None):
    path.mkdir(parents=True, exist_ok=True)
    env = {"GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@e", "GIT_COMMITTER_NAME": "t",
           "GIT_COMMITTER_EMAIL": "t@e", "PATH": os.environ.get("PATH", "")}
    subprocess.run(["git", "init", "-q"], cwd=path, check=True, env=env)
    for relative, payload in (files or {}).items():
        target = Path(path) / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(payload, encoding="utf-8")
    subprocess.run(["git", "add", "-A"], cwd=path, check=True, env=env)
    subprocess.run(["git", "commit", "-q", "--allow-empty", "-m", "scaffold"], cwd=path,
                   check=True, env=env)


def git_head(path):
    return subprocess.run(["git", "rev-parse", "HEAD"], cwd=path, check=True,
                          stdout=subprocess.PIPE).stdout.decode().strip()


def scaffold_repo(root):
    """One committed scaffold per test root, shared by every plan document built from it."""
    repo = Path(root) / "scaffold"
    if not (repo / ".git").exists():
        init_repo(repo, files={SCAFFOLD_FILE: SCAFFOLD_KERNEL})
    return repo, git_head(repo)



class FakeNative:
    def __init__(self, *, valid_grants=None):
        self.valid_grants = valid_grants or {}
        self.calls = []

    def grant_show(self, grant):
        self.calls.append(("grant_show", grant))
        return {"state": {"valid": self.valid_grants.get(grant, True)},
                "grant": {}, "run": None}


class Farm:
    """Scripted native controllers: one phase per started slot."""

    def __init__(self, *, finish_after=2, clock=None, on_observe=None):
        self.started = []
        self.members = {}
        self.phases = {}
        self.cutoffs = []
        self.releases = []
        self.reclaims = []
        self._seen = {}
        self.finish_after = finish_after
        self.release_gaps = set()
        self.ignore_cutoff = False
        self.reclaim_gaps = set()
        self.max_workers = 0
        self.max_controllers = 0
        self._clock = clock or (lambda: datetime.now(timezone.utc))
        self.unknown = set()
        self.terminations = {}
        # Per-member launch receipt the real controller journal would carry; absent means unproven.
        self.launches = {}
        # Observation hook for a test that has to act *while* the trial runs (for example a Worker
        # submitting a candidate); it sees the same observation the scheduler just read.
        self.on_observe = on_observe

    def start(self, *, assignment, assignment_path, worktree_selector, title):
        slot = assignment["slotId"]
        if slot in self.unknown:
            raise NativeOutcomeUnknown("peer_native_outcome_unknown", reason="test_timeout")
        self.started.append(slot)
        self.members[slot] = [member["memberId"] for member in assignment["members"]]
        self.phases[slot] = "running"
        self.max_workers = max(self.max_workers,
                               sum(len(self.members[key]) for key in self.phases
                                   if self.phases[key] != "released"))
        self.max_controllers = max(self.max_controllers,
                                   len([key for key, phase in self.phases.items()
                                        if phase not in ("released",)]))
        return {"terminal": "term-" + slot, "wrapper": "/fake/wrapper",
                "wrapperSha256": "0" * 64, "startedAt": self._clock().isoformat()}

    def seen(self, slot):
        return self._seen.get(slot, 0)

    def observe(self, slot):
        if self.phases.get(slot) == "running":
            self._seen[slot] = self._seen.get(slot, 0) + 1
            if self._seen[slot] >= self.finish_after:
                self.phases[slot] = "awaiting_release"
        phase = self.phases.get(slot, "prepared")
        released = ({member: {"state": "released"} for member in self.members.get(slot, [])}
                    if phase in ("released", "unresolved") else {})
        observation = {"phase": phase, "runId": "run-" + slot,
                       "members": {member: {"dispatchId": "d-" + member, "state": "stopped",
                                             "launch": self.launches.get(member)}
                                   for member in self.members.get(slot, [])},
                       "released": released, "gaps": [],
                       "termination": self.terminations.get(slot, "unknown")}
        if self.on_observe is not None:
            self.on_observe(slot, observation)
        return observation

    def request_cutoff(self, slot, *, reason, member_id=None):
        self.cutoffs.append((slot, reason))
        if self.ignore_cutoff:
            return
        if self.phases.get(slot) in ("running", None):
            self.phases[slot] = "awaiting_release"

    def request_release(self, slot):
        self.releases.append(slot)
        self.phases[slot] = "unresolved" if slot in self.release_gaps else "released"

    def reclaim(self, slot, *, terminal=None):
        self.reclaims.append((slot, terminal))
        if slot in self.reclaim_gaps:
            raise NativeOutcomeUnknown("peer_native_outcome_unknown", reason="test_timeout")
        return {"terminal": terminal, "ptyKilled": True,
                "observedAt": self._clock().isoformat()}


class FakeProvisioner:
    def __init__(self, root):
        self.root = root

    def verify_baseline(self, base_sha, scaffold_sha):
        return {"repo": str(self.root)}

    def provision(self, members, *, scaffold_sha):
        rows = []
        for member in members:
            path = self.root / "worktrees" / member["memberId"]
            init_repo(path, files={SCAFFOLD_FILE: SCAFFOLD_KERNEL})
            head = git_head(path)
            rows.append({"memberId": member["memberId"], "group": member["group"],
                         "path": str(path), "selector": "path:" + str(path),
                         "head": head, "state": "created",
                         "manifestSha256": "0" * 64})
        return {"worktrees": rows, "manifest": {"sha256": "0" * 64, "entries": 1},
                "root": str(self.root)}


class SchedulerTest(unittest.TestCase):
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

    def write_plan(self, peers=1, *, document=None, max_workers=1, controller_limit=1,
                   plan_name="plan.json", **plan_kwargs):
        """Write the plan file the scheduler reads (mode 0600) and return its path."""
        if document is None:
            document = plan_document(self.work, peers, max_workers=max_workers,
                                     controller_limit=controller_limit, **plan_kwargs)
        plan_path = self.work / plan_name
        plan_path.write_text(json.dumps(document) + "\n", encoding="utf-8")
        os.chmod(plan_path, 0o600)
        return plan_path

    def replay_prepared(self, document, slots):
        """A journal already at `prepared`, as an earlier attempt over this plan leaves it."""
        plan_hash = plan_module.plan_hash(plan_module.validate(document))
        journal = open_journal(self.state, plan_sha256=plan_hash)
        journal.append(state="prepared", event="trial_prepared", details={
            "launchId": "launch-1", "planSha256": plan_hash,
            "trialId": document["trialId"],
            "workingDir": str(self.work), "archiveDir": str(self.archive),
            "controlPlane": {"url": "http://127.0.0.1:9",
                             "bearer": {"sha256": "f" * 64}},
            "resolved": plan_module.resolved(plan_module.validate(document)),
            "slots": slots})
        return journal

    def replay_provisioning(self, journal, document):
        """Replay the provisioning transitions an earlier attempt already journalled."""
        journal.transition("provisioning", event="provisioning_started", details={})
        binding = FakeProvisioner(self.work).provision(document["members"],
                                                       scaffold_sha="b" * 40)
        journal.transition("running", event="provisioned",
                           details={"worktrees": binding["worktrees"],
                                    "manifestSha256": "0" * 64})

    def run_with_broken_archive(self, document, farm):
        """A first attempt whose archive step fails: `released`, with the freeze already sealed."""
        scheduler = self.scheduler(document, farm)

        def failing_create(*args, **kwargs):
            raise OSError("archive root unavailable")

        with mock.patch.object(archive_module, "create", failing_create):
            return scheduler.run()

    def advancing_clock(self):
        """A clock that moves one second per read, so a deadline can fire inside one test."""
        now = [datetime.now(timezone.utc)]

        def clock():
            now[0] += timedelta(seconds=1)
            return now[0]

        return clock

    def scheduler(self, document, farm, *, native=None, plan_name="plan.json", clock=None,
                  evaluator=None, diff_stat=None, native_control_plane=False):
        plan_path = self.write_plan(document=document, plan_name=plan_name)
        return Scheduler(
            plan_path=plan_path, state_dir=self.state, launch_id="launch-1",
            control_plane_url=(scheduler_module.NATIVE_CONTROL_PLANE if native_control_plane
                               else "http://127.0.0.1:9"),
            bearer_file=None if native_control_plane else str(self.bearer),
            archive_dir=self.archive, native=native or FakeNative(), supervisor=farm,
            provisioner=FakeProvisioner(self.work), poll_seconds=0,
            sleep=lambda _seconds: None, clock=clock, evaluator=evaluator,
            diff_stat=diff_stat)

    def test_sixteen_peers_four_workers_two_controllers(self):
        farm = Farm(finish_after=5)
        document = plan_document(self.work, 16, max_workers=4, controller_limit=4)
        result = self.scheduler(document, farm).run()
        self.assertEqual(result["state"], "archived")
        self.assertEqual(len(farm.started), 16)
        self.assertEqual(len(set(farm.started)), 16)
        self.assertEqual(farm.max_workers, 4)
        self.assertEqual(farm.max_controllers, 4)
        self.assertEqual(len(farm.reclaims), 16)
        summary = json.loads((self.state / "captures" / "trial-summary.json")
                             .read_text(encoding="utf-8"))
        self.assertEqual(summary["reservations"]["peakWorkers"], 4)
        self.assertEqual(summary["reservations"]["peakControllers"], 4)
        # The summary is written before the archive step so its bytes can be captured into the
        # archive; the archive verdict is a separate field, never a guessed state.
        self.assertEqual(summary["state"], "released")
        self.assertEqual(summary["archive"]["state"], "pending")
        self.assertEqual(result["archive"]["state"], "archived")

    def test_lifecycle_hooks_fire_in_order_with_the_observation(self):
        # on_tick / on_slot_event are the deterministic extension points a later integrator (M3) and
        # governance hook (M4) attach to. They must fire once per poll and once per observed slot,
        # in that order, carrying the observation the scheduler itself acts on; unset (every other
        # test) they must do nothing, which is why the rest of the suite stays green.
        farm = Farm(finish_after=2)
        document = plan_document(self.work, 1, max_workers=1, controller_limit=1)
        events = []
        scheduler = self.scheduler(document, farm)
        scheduler.on_tick = lambda journal: events.append(("tick", journal.state()))
        scheduler.on_slot_event = lambda slot, observation: events.append(
            ("slot", slot["slotId"], observation["phase"]))
        result = scheduler.run()
        self.assertEqual(result["state"], "archived")
        # Poll 1 starts slot-00, so it has no observation to announce; poll 2 observes it still
        # running; poll 3's observe advances it to awaiting_release, the phase teardown then acts on.
        self.assertEqual(events, [
            ("tick", "running"),
            ("tick", "running"), ("slot", "slot-00", "running"),
            ("tick", "running"), ("slot", "slot-00", "awaiting_release"),
        ])

    def test_the_capture_and_summary_record_the_worker_launch(self):
        # #169: the effective launch was known only inside the controller journal, which the archive
        # does not copy. It has to reach the capture and the summary, or the archive cannot show it.
        farm = Farm(finish_after=1)
        farm.launches["peer-00"] = {
            "requested": {"agent": "trae", "model": "gpt-5.4", "effort": "high"},
            "effective": {"agent": "trae", "model": "gpt-5.4", "effort": None}}
        document = plan_document(self.work, 1, max_workers=1, controller_limit=1)
        document["runtime"] = {"cli": "orca", "agent": "trae", "model": "gpt-5.4",
                               "effort": "high"}
        result = self.scheduler(document, farm).run()
        self.assertEqual(result["state"], "archived")
        capture = json.loads((self.state / "captures" / "slot-00" / "capture-row.json")
                             .read_text(encoding="utf-8"))
        self.assertEqual(capture["members"][0]["launch"]["effective"]["model"], "gpt-5.4")
        summary = json.loads((self.state / "captures" / "trial-summary.json")
                             .read_text(encoding="utf-8"))
        self.assertEqual(summary["plan"]["runtime"]["model"], "gpt-5.4")
        self.assertEqual(summary["members"][0]["launch"]["requested"]["effort"], "high")
        report = summary_module.report(summary)
        self.assertIn("worker launch pin (plan): agent=trae, model=gpt-5.4, effort=high", report)
        self.assertIn("| peer-00 | agent=trae, model=gpt-5.4 |", report)

    def test_a_worker_without_a_launch_receipt_is_reported_as_unproven(self):
        farm = Farm(finish_after=1)
        document = plan_document(self.work, 1, max_workers=1, controller_limit=1)
        self.scheduler(document, farm).run()
        summary = json.loads((self.state / "captures" / "trial-summary.json")
                             .read_text(encoding="utf-8"))
        self.assertIsNone(summary["members"][0]["launch"])
        self.assertIn("| peer-00 | unproven |", summary_module.report(summary))

    def test_controller_capacity_bounds_a_wider_worker_limit(self):
        farm = Farm(finish_after=5)
        document = plan_document(self.work, 6, max_workers=6, controller_limit=2)
        result = self.scheduler(document, farm).run()
        self.assertEqual(result["state"], "archived")
        # A Worker slot is not a controller slot: two controller terminals cannot supervise six
        # concurrent Runs, so the constructible wave is bounded by the smaller limit.
        self.assertLessEqual(farm.max_workers, 2)
        self.assertLessEqual(farm.max_controllers, 2)

    def test_a_provisioning_timeout_stops_before_any_controller_or_terminal_is_created(self):
        # Issue #173: the worktree readiness wait can legitimately outlast the capture timeout, so
        # provisioning has its own bound; when that bound fires, the trial stops instead of
        # starting a controller terminal on a worktree the runtime never confirmed.
        release = threading.Event()
        work = self.work
        farm = Farm(finish_after=1)

        class BlockingProvisioner(FakeProvisioner):
            def provision(self, members, *, scaffold_sha):
                release.wait(5.0)
                return {"worktrees": [], "manifest": {"sha256": "0" * 64, "entries": 0},
                        "root": str(work)}

        plan_path = self.write_plan()
        scheduler = Scheduler(
            plan_path=plan_path, state_dir=self.state, launch_id="launch-1",
            control_plane_url="http://127.0.0.1:9", bearer_file=str(self.bearer),
            archive_dir=self.archive, native=FakeNative(), supervisor=farm,
            provisioner=BlockingProvisioner(self.work), poll_seconds=0,
            sleep=lambda _seconds: None, provision_timeout=0.05)
        try:
            result = scheduler.run()
        finally:
            release.set()
        # The bound fired while the provisioner was still waiting: the trial does not advance, the
        # gap names the timeout, and no controller start (which creates the controller terminal)
        # was attempted.
        self.assertEqual(result["state"], "provisioning")
        self.assertTrue(any(gap["code"] == "provision_failed" for gap in result["gaps"]))
        self.assertEqual(farm.started, [])

    def test_a_provisioning_step_longer_than_the_capture_timeout_still_reaches_scheduling(self):
        # The positive half of the same contract: a readiness wait longer than `capture_timeout`
        # but inside `provision_timeout` must be allowed to finish, not abandoned as a capture
        # step timeout.
        class SlowProvisioner(FakeProvisioner):
            def provision(self, members, *, scaffold_sha):
                time.sleep(0.2)
                return super().provision(members, scaffold_sha=scaffold_sha)

        farm = Farm(finish_after=1)
        plan_path = self.write_plan()
        scheduler = Scheduler(
            plan_path=plan_path, state_dir=self.state, launch_id="launch-1",
            control_plane_url="http://127.0.0.1:9", bearer_file=str(self.bearer),
            archive_dir=self.archive, native=FakeNative(), supervisor=farm,
            provisioner=SlowProvisioner(self.work), poll_seconds=0,
            sleep=lambda _seconds: None, capture_timeout=0.05, provision_timeout=5.0)
        result = scheduler.run()
        self.assertNotEqual(result["state"], "provisioning")
        self.assertFalse(any(gap["code"] == "provision_failed" for gap in result["gaps"]))
        self.assertEqual(farm.started, ["slot-00"])
        self.assertEqual(result["state"], "archived")

    def test_the_summary_names_how_each_run_ended(self):
        # Two independent Runs that ended differently must not collapse into one trial-wide answer.
        farm = Farm(finish_after=1)
        farm.terminations.update({"slot-00": "completed", "slot-01": "cutoff"})
        document = plan_document(self.work, 2, max_workers=2, controller_limit=2)
        result = self.scheduler(document, farm).run()
        self.assertEqual(result["state"], "archived")
        summary = json.loads((self.state / "captures" / "trial-summary.json")
                             .read_text(encoding="utf-8"))
        self.assertEqual(summary["termination"], {
            "reason": "mixed",
            "slots": {"slot-00": "completed", "slot-01": "cutoff"}})

    def test_a_native_control_plane_records_the_transport_not_an_invented_url(self):
        # `--native-control-plane` means the Runner's native calls are this host's own `orca` CLI;
        # there is no URL to record, so both the journal and the summary name the transport. Writing
        # the private sentinel as a URL would describe a control plane a reader cannot reach.
        farm = Farm(finish_after=1)
        document = plan_document(self.work, 1)
        result = self.scheduler(document, farm, native_control_plane=True).run()
        self.assertEqual(result["state"], "archived")
        records = [json.loads(line) for line in
                   (self.state / "journal.v1.jsonl").read_text(encoding="utf-8").splitlines()
                   if line.strip()]
        prepared = next(record for record in records
                        if record.get("event") == "trial_prepared")
        self.assertEqual(prepared["details"]["controlPlane"], {"transport": "orca-cli"})
        summary = json.loads((self.state / "captures" / "trial-summary.json")
                             .read_text(encoding="utf-8"))
        self.assertEqual(summary["controlPlane"], {"transport": "orca-cli"})

    def test_an_unknown_controller_start_keeps_the_slot_and_capacity(self):
        farm = Farm(finish_after=1)
        farm.unknown.add("slot-00")
        document = plan_document(
            self.work, 3, max_workers=1, controller_limit=1,
            deadline=(datetime.now(timezone.utc) + timedelta(seconds=8)).isoformat())
        result = self.scheduler(document, farm, clock=self.advancing_clock()).run()
        # The first slot never started and its reservation was kept; nothing else fits behind it.
        self.assertEqual(farm.started, [])
        self.assertTrue(any(gap["code"] == "controller_start_unknown"
                            for gap in result["gaps"]))
        # The archive copy may exist, but the trial is not called archived while the reservation
        # (and therefore a possibly-live controller) is outstanding.
        self.assertEqual(result["state"], "released")
        self.assertTrue(any(gap["code"] == "unreleased_reservation"
                            for gap in result["gaps"]))
        summary = json.loads((self.state / "captures" / "trial-summary.json")
                             .read_text(encoding="utf-8"))
        self.assertEqual(summary["reservations"]["active"], ["slot-00"])
        self.assertEqual(summary["reservations"]["workerSlotsUsed"], 1)

    def test_a_silent_controller_is_bounded_by_a_watchdog_and_keeps_its_slot(self):
        farm = Farm(finish_after=10 ** 9)
        document = plan_document(
            self.work, 2, max_workers=1, controller_limit=1,
            deadline=(datetime.now(timezone.utc) + timedelta(hours=1)).isoformat())
        document["limits"].update({"startupTimeoutMs": 1000,
                                   "perWorkerDurationMs": 1000,
                                   "stopGraceMs": 0, "evaluatorDrainMs": 0})
        farm.ignore_cutoff = True
        result = self.scheduler(document, farm, clock=self.advancing_clock()).run()
        self.assertEqual(result["state"], "released")
        self.assertTrue(any(gap["code"] == "group_watchdog_expired"
                            for gap in result["gaps"]))
        summary = json.loads((self.state / "captures" / "trial-summary.json")
                             .read_text(encoding="utf-8"))
        self.assertEqual(summary["reservations"]["active"], ["slot-00"])

    def test_a_queued_grant_that_expired_is_not_used_or_renewed(self):
        farm = Farm(finish_after=1)
        document = plan_document(self.work, 2, max_workers=1, controller_limit=1)
        native = FakeNative(valid_grants={"grant-00": False})
        result = self.scheduler(document, farm, native=native).run()
        self.assertNotIn("slot-00", farm.started)
        self.assertIn("slot-01", farm.started)
        self.assertEqual(result["state"], "archived")

    def test_a_stop_marker_stops_admission_and_records_the_reason(self):
        farm = Farm(finish_after=100)
        document = plan_document(self.work, 3, max_workers=1, controller_limit=1)
        scheduler = self.scheduler(document, farm)
        stop = self.state / "stop.v1.json"
        stop.parent.mkdir(mode=0o700, exist_ok=True)
        stop.write_text(json.dumps({"reason": "operator", "requestedAt":
                                    datetime.now(timezone.utc).isoformat()}),
                        encoding="utf-8")
        result = scheduler.run()
        self.assertEqual(result["state"], "archived")
        self.assertEqual(farm.started, [])
        journal = (self.state / "journal.v1.jsonl").read_text(encoding="utf-8")
        self.assertIn("operator", journal)
        summary = json.loads((self.state / "captures" / "trial-summary.json")
                             .read_text(encoding="utf-8"))
        self.assertEqual(len(summary["members"]), 3)
        self.assertTrue(all(row["release"]["state"] == "none"
                            for row in summary["members"]))

    def test_a_second_scheduler_is_refused_by_the_trial_lock(self):
        document = plan_document(self.work, 1, max_workers=1, controller_limit=1)
        scheduler = self.scheduler(document, Farm())
        journal = open_journal(self.state, plan_sha256=plan_module.plan_hash(
            plan_module.validate(document)))
        with journal.holder():
            with self.assertRaises(Refusal) as raised:
                scheduler.run()
        self.assertEqual(raised.exception.code, "peer_scheduler_exists")

    def test_archive_failure_is_recorded_and_not_reported_as_archived(self):
        farm = Farm(finish_after=1)
        document = plan_document(self.work, 1, max_workers=1, controller_limit=1)
        scheduler = self.scheduler(document, farm)
        os.chmod(self.archive, 0o777)
        self.addCleanup(os.chmod, self.archive, 0o700)
        result = scheduler.run()
        self.assertEqual(result["state"], "released")
        self.assertTrue(any(gap["code"] == "archive_failed" for gap in result["gaps"]))
        self.assertEqual(result["archive"]["state"], "failed")

    def test_the_archive_covers_every_capture_file_the_trial_froze(self):
        # The completeness claim at the real call site: the freeze happens after the last capture
        # write (the capture tree is identical afterwards), and the manifest it produces names
        # every one of those files rather than a subset that happened to be readable.
        farm = Farm(finish_after=1)
        document = plan_document(self.work, 1, max_workers=1, controller_limit=1)
        result = self.scheduler(document, farm).run()
        self.assertEqual(result["state"], "archived")
        capture_dir = self.state / "captures"
        frozen = json.loads((self.state / "freeze.v1" / "freeze.v1.json")
                            .read_text(encoding="utf-8"))
        frozen_paths = {row["path"] for row in frozen["files"]}
        on_disk = {path.relative_to(capture_dir).as_posix()
                   for path in capture_dir.rglob("*") if path.is_file()}
        self.assertEqual(frozen_paths, on_disk)
        manifest = json.loads((Path(result["archive"]["path"]) / "manifest.json")
                              .read_text(encoding="utf-8"))
        self.assertEqual({row["path"] for row in manifest["files"]} - {"report.md"},
                         {"capture/" + relative for relative in frozen_paths})
        self.assertFalse(any(gap["code"] == "capture_changed_after_freeze"
                             for gap in result["gaps"]))

    def test_a_retry_renders_the_report_from_the_frozen_summary(self):
        # Review finding (#172): the archive's `files` came from the freeze but `report.md` and the
        # index `members` came from the live `captures/trial-summary.json`. Editing that file after
        # the freeze produced an archive whose report contradicted the summary archived beside it.
        # This is that scenario end to end: a first attempt that leaves the snapshot sealed, then a
        # retry over a summarised-but-edited capture.
        farm = Farm(finish_after=1)
        document = plan_document(self.work, 1, max_workers=1, controller_limit=1)
        first = self.run_with_broken_archive(document, farm)
        self.assertEqual(first["state"], "released")
        self.assertTrue(archive_module.has_freeze(self.state / "freeze.v1"))
        summary_path = self.state / "captures" / "trial-summary.json"
        frozen_reason = json.loads(summary_path.read_text(encoding="utf-8"))["termination"]["reason"]
        edited = json.loads(summary_path.read_text(encoding="utf-8"))
        edited["termination"]["reason"] = "DIAGNOSTIC_CHANGED_AFTER_FREEZE"
        summary_module.write(summary_path, edited)

        second = self.scheduler(document, farm).run()
        self.assertEqual(second["state"], "archived")
        archived = Path(second["archive"]["path"])
        report = (archived / "report.md").read_text(encoding="utf-8")
        recorded = json.loads((archived / "capture" / "trial-summary.json")
                              .read_text(encoding="utf-8"))
        self.assertEqual(recorded["termination"]["reason"], frozen_reason)
        self.assertIn("termination: %s" % frozen_reason, report)
        self.assertNotIn("DIAGNOSTIC_CHANGED_AFTER_FREEZE", report)
        gap = [entry for entry in second["gaps"]
               if entry["code"] == "capture_changed_after_freeze"]
        self.assertEqual(len(gap), 1)
        self.assertEqual(gap[0]["paths"], ["trial-summary.json"])

    def test_a_retry_reuses_the_frozen_capture_and_names_a_later_change(self):
        # A first attempt can leave the trial at `released` with the snapshot already sealed (here:
        # the archive root is briefly unwritable). The retry must archive those bytes again, not
        # re-read the capture — and a file that lands after the freeze is reported, not absorbed.
        farm = Farm(finish_after=1)
        document = plan_document(self.work, 1, max_workers=1, controller_limit=1)
        first = self.run_with_broken_archive(document, farm)
        self.assertEqual(first["state"], "released")
        frozen = json.loads((self.state / "freeze.v1" / "freeze.v1.json")
                            .read_text(encoding="utf-8"))
        snapshot_bytes = {row["path"]: row["sha256"] for row in frozen["files"]}

        (self.state / "captures" / "slot-00" / "straggler.txt").write_text(
            "late\n", encoding="utf-8")
        second = self.scheduler(document, farm).run()
        self.assertEqual(second["state"], "archived")
        gap = [entry for entry in second["gaps"]
               if entry["code"] == "capture_changed_after_freeze"]
        self.assertEqual(len(gap), 1)
        self.assertEqual(gap[0]["paths"], ["slot-00/straggler.txt"])
        manifest = json.loads((Path(second["archive"]["path"]) / "manifest.json")
                              .read_text(encoding="utf-8"))
        recorded = {row["path"]: row["sha256"] for row in manifest["files"]}
        self.assertNotIn("capture/slot-00/straggler.txt", recorded)
        for relative, digest_value in snapshot_bytes.items():
            self.assertEqual(recorded["capture/" + relative], digest_value)


    def test_restart_does_not_start_a_second_controller_or_reset_the_deadline(self):
        document = plan_document(self.work, 2, max_workers=1, controller_limit=1)
        self.write_plan(document=document)
        journal = self.replay_prepared(document, [
            {"slotId": "slot-00", "group": "g00", "members": ["peer-00"]},
            {"slotId": "slot-01", "group": "g01", "members": ["peer-01"]}])
        self.replay_provisioning(journal, document)
        journal.append(state="running", event=RESERVATION_REQUESTED,
                       details={"reservationId": "slot-00", "members": ["peer-00"],
                                "controllerSlot": True, "group": "g00"})
        journal.append(state="running", event="controller_started",
                       details={"slotId": "slot-00", "terminal": "term-slot-00",
                                "wrapper": "/w", "wrapperSha256": "0" * 64})
        farm = Farm(finish_after=1)
        farm.members["slot-00"] = ["peer-00"]
        farm.phases["slot-00"] = "awaiting_release"
        scheduler = self.scheduler(document, farm)
        result = scheduler.run()
        self.assertEqual(result["state"], "archived")
        self.assertNotIn("slot-00", farm.started)
        self.assertIn("slot-01", farm.started)
        summary = json.loads((self.state / "captures" / "trial-summary.json")
                             .read_text(encoding="utf-8"))
        self.assertEqual(summary["plan"]["limits"]["trialDeadlineAt"],
                         document["limits"]["trialDeadlineAt"])

    def test_a_baseline_copy_that_no_longer_reads_is_a_gap_not_a_failed_run(self):
        # #170 review: on restart the recorded baseline copy is re-verified. A copy that now
        # contains a symlink must be one registration gap, not an exception that aborts the trial.
        document = plan_document(self.work, 1, max_workers=1, controller_limit=1,
                                 evaluator=evaluator_declaration())
        self.write_plan(document=document)
        journal = self.replay_prepared(
            document, [{"slotId": "slot-00", "group": "g00", "members": ["peer-00"]}])
        self.replay_provisioning(journal, document)
        baseline = self.work / "baseline.v1"
        baseline.mkdir(mode=0o700)
        (baseline / "linked").symlink_to("/etc/hostname")
        journal.append(state="running", event="evaluator_baseline_prepared",
                       details={"path": str(baseline), "sha256": "0" * 64})
        evaluator = FakeEvaluator([])
        result = self.scheduler(document, Farm(finish_after=1),
                                evaluator=evaluator).run()
        self.assertEqual(result["state"], "archived")
        gaps = [gap for gap in result["gaps"] if gap["code"] == "evaluator_registration_failed"]
        self.assertTrue(gaps)
        self.assertEqual(gaps[0]["detail"], "evaluator_baseline_unsafe")
        self.assertEqual(evaluator.registrations, [])

    def test_an_unknown_start_with_spare_capacity_is_not_reserved_twice(self):
        # The bug this pins: with spare capacity the scheduler used to pick the unknown slot again,
        # append a second `reservation_requested`, and abort the trial with
        # `peer_reservation_duplicate` instead of starting the next group.
        farm = Farm(finish_after=1)
        farm.unknown.add("slot-00")
        document = plan_document(
            self.work, 2, max_workers=2, controller_limit=2,
            deadline=(datetime.now(timezone.utc) + timedelta(seconds=20)).isoformat())
        result = self.scheduler(document, farm, clock=self.advancing_clock()).run()
        self.assertEqual(farm.started, ["slot-01"])
        self.assertTrue(any(gap["code"] == "controller_start_unknown" for gap in result["gaps"]))
        self.assertEqual(result["state"], "released")
        self.assertTrue(any(gap["code"] == "unreleased_reservation" for gap in result["gaps"]))
        summary = json.loads((self.state / "captures" / "trial-summary.json")
                             .read_text(encoding="utf-8"))
        self.assertEqual(summary["reservations"]["active"], ["slot-00"])

    def test_a_controller_that_reports_unresolved_keeps_its_reservation(self):
        farm = Farm(finish_after=1)
        farm.release_gaps.add("slot-00")
        document = plan_document(self.work, 1, max_workers=1, controller_limit=1)
        result = self.scheduler(document, farm).run()
        self.assertEqual(result["state"], "released")
        self.assertTrue(any(gap["code"] == "release_unproven" for gap in result["gaps"]))
        summary = json.loads((self.state / "captures" / "trial-summary.json")
                             .read_text(encoding="utf-8"))
        self.assertEqual(summary["reservations"]["active"], ["slot-00"])

    def test_a_configured_usage_provider_is_preserved_not_degraded_to_unknown(self):
        from peer_swarm import usage as usage_module
        original = usage_module._run_preserve
        seen = {}

        def fake_preserve(config, run_id, dispatch_id, output, timeout):
            # The preserve helper requires its output directory to exist before it starts.
            self.assertTrue(output.parent.is_dir())
            output.write_text('{"state": "preserved_partial"}\n', encoding="utf-8")
            seen["output"] = output
            return ({"coverage": "partial", "state": "preserved_partial",
                     "receipt": {"path": str(output), "sha256": "0" * 64},
                     "gaps": [], "observedAt": "2026-01-01T00:00:00+00:00"}, None)

        usage_module._run_preserve = fake_preserve
        self.addCleanup(setattr, usage_module, "_run_preserve", original)
        farm = Farm(finish_after=1)
        document = plan_document(self.work, 1, max_workers=1, controller_limit=1)
        scheduler = self.scheduler(document, farm)
        scheduler.usage_config = {"binding": "binding.json", "bindingSha256": "c" * 64,
                                  "runtimeId": "runtime-1", "provider": "trae"}
        result = scheduler.run()
        self.assertEqual(result["state"], "archived")
        summary = json.loads((self.state / "captures" / "trial-summary.json")
                             .read_text(encoding="utf-8"))
        self.assertEqual(summary["usage"]["members"]["peer-00"]["coverage"], "partial")
        self.assertEqual(seen["output"].parent.name, "usage")
        self.assertTrue(seen["output"].is_file())

    def test_a_restart_at_captured_reuses_the_written_capture_rows(self):
        document = plan_document(self.work, 1, max_workers=1, controller_limit=1)
        self.write_plan(document=document)
        journal = self.replay_prepared(
            document, [{"slotId": "slot-00", "group": "g00", "members": ["peer-00"]}])
        self.replay_provisioning(journal, document)
        journal.append(state="running", event=RESERVATION_REQUESTED,
                       details={"reservationId": "slot-00", "members": ["peer-00"],
                                "controllerSlot": True, "group": "g00"})
        journal.append(state="running", event="controller_started",
                       details={"slotId": "slot-00", "terminal": "term-slot-00",
                                "wrapper": "/w", "wrapperSha256": "0" * 64})
        journal.append(state="running", event="group_torn_down",
                       details={"slotId": "slot-00"})
        journal.append(state="running", event="reservation_released",
                       details={"reservationId": "slot-00",
                                "evidence": {"released": ["peer-00"],
                                             "controllerReclaimed": True}})
        journal.transition("stopping", event="trial_stopping", details={})
        journal.transition("quiescent", event="quiescent", details={})
        journal.transition("captured", event="capture_complete", details={})
        capture_dir = self.state / "captures" / "slot-00"
        capture_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        row = {"slot": {"slotId": "slot-00", "group": "g00", "members": ["peer-00"]},
               "manifest": {"schemaVersion": 1, "kind": "peer_trial_capture", "files": []},
               "manifestSha256": "0" * 64,
               "members": [{"memberId": "peer-00", "runId": "run-00",
                            "dispatchId": "d-peer-00", "dispatchState": "stopped",
                            "worktree": str(self.work / "worktrees" / "peer-00"),
                            "evidence": {"head": "a" * 40}}],
               "usage": {"peer-00": {"final": False, "coverage": "unknown",
                                     "receipt": None, "gaps": []}},
               "board": None, "evaluator": None, "directory": str(capture_dir)}
        (capture_dir / "capture-row.json").write_text(json.dumps(row) + "\n", encoding="utf-8")
        result = self.scheduler(document, Farm()).run()
        self.assertEqual(result["state"], "archived")
        summary = json.loads((self.state / "captures" / "trial-summary.json")
                             .read_text(encoding="utf-8"))
        self.assertEqual([row["memberId"] for row in summary["members"]], ["peer-00"])


class FakeEvaluator:
    """The trusted service's document shapes, without a store or a child process.

    `archive_summary` keeps the shape the evaluator itself returns; the mutation verbs record what the
    scheduler asked for, which is what the wiring assertions are about (the real store is exercised
    end-to-end in `test_peer_evaluator_wiring.py`).
    """

    def __init__(self, rows, *, direction="maximize"):
        self.rows = rows
        self.direction = direction
        # The controller needs a store directory and a config *file* to hand each Worker; a fake
        # handle names them without a store behind them (nothing in the fake dispatch reads them).
        self.root = Path("/fake/evaluator-store")
        self.config_path = "/fake/evaluator-config.json"
        self.calls = []
        self.registrations = []
        self.run_bindings = []
        self.cutoffs = []
        self.drains = []
        self.recoveries = 0

    def register_trial(self, *, trial_id, members, cutoff_at, baseline_root, candidate_roots,
                       run_id=None):
        self.registrations.append({"trialId": trial_id, "members": list(members),
                                   "cutoffAt": cutoff_at, "baselineRoot": baseline_root,
                                   "candidateRoots": dict(candidate_roots), "runId": run_id})
        return {"ok": True, "replayed": len(self.registrations) > 1, "bound": False,
                "trial": {"trialId": trial_id, "runId": run_id, "runs": {},
                          "members": sorted(members), "cutoffAt": cutoff_at,
                          "baselineHash": "0" * 64,
                          "adapter": {"name": "mls-bench", "version": 1},
                          "configHash": "1" * 64,
                          "registeredAt": "2026-01-01T00:00:00+00:00"}}

    def bind_run(self, *, trial_id, run_id, members):
        self.run_bindings.append({"trialId": trial_id, "runId": run_id,
                                  "members": list(members)})
        return {"ok": True, "replayed": False, "runId": run_id, "members": sorted(members),
                "runs": {run_id: sorted(members)}}

    def cutoff(self, *, trial_id, reason, member_id=None):
        self.cutoffs.append({"trialId": trial_id, "reason": reason, "memberId": member_id})
        return {"ok": True, "replayed": False, "scope": "trial" if member_id is None else
                "member", "memberId": member_id,
                "cutoff": {"cutoffAt": "2026-01-01T00:00:00+00:00", "reason": reason}}

    def drain(self, *, max_items=None, reason="drain"):
        self.drains.append(reason)
        return {"ok": True, "processed": [], "queue": {"members": {}}}

    def recover(self):
        self.recoveries += 1
        return {"ok": True, "requeued": [], "unknown": [], "already": [],
                "queue": {"members": {}}}

    def archive_summary(self, *, trial_id):
        self.calls.append(trial_id)
        return {
            "schemaVersion": 1,
            "trial": {"trialId": trial_id, "runId": "run-slot-00", "members": ["peer-00"],
                      "runs": {"run-slot-00": ["peer-00"]},
                      "cutoffAt": "2030-01-01T00:00:00+00:00", "baselineHash": "0" * 64,
                      "adapter": {"name": "mls-bench", "version": 1},
                      "configHash": "1" * 64,
                      "registeredAt": "2026-01-01T00:00:00+00:00"},
            "rule": {"direction": self.direction,
                     "tieBreak": ["earliestAccepted", "candidateSha256"]},
            "submissions": self.rows,
            "selection": None,
            "hidden": None,
        }


class OverflowEvaluator(FakeEvaluator):
    """A store whose recovery finds an admission over a queue bound (#170)."""

    def recover(self):
        self.recoveries += 1
        return {"ok": True, "requeued": [], "unknown": [],
                "already": ["sub-overflow-1"], "queue": {"members": {}}}


def evaluator_declaration():
    return {"adapter": "mls-bench", "version": 1, "configSha256": "1" * 64}


def submission_row(submission_id, member, score):
    return {"submissionId": submission_id, "memberId": member, "requestId": "req-" + member,
            "state": "finished", "acceptedAt": "2026-01-01T00:10:00+00:00",
            "candidateSha256": "2" * 64, "manifest": [], "editReport": {},
            "claimed": {"score": 99.0}, "outcome": "valid", "score": score, "reason": None,
            "finishedAt": "2026-01-01T00:11:00+00:00", "eligible": True, "late": False}


class ObservationProjectionTest(SchedulerTest):
    """D7: the two projections the Overview reads, written by the real scheduler."""

    def test_members_projection_publishes_one_honest_row_per_member(self):
        document = plan_document(self.work, 2, max_workers=2, controller_limit=2)
        result = self.scheduler(document, Farm(finish_after=2)).run()
        self.assertEqual(result["state"], "archived")
        projection = json.loads((self.state / "members.v1.json").read_text(encoding="utf-8"))
        self.assertEqual(projection["schemaVersion"], 1)
        self.assertEqual(projection["trialId"], "trial-16")
        rows = projection["members"]
        self.assertEqual([row["memberId"] for row in rows], ["peer-00", "peer-01"])
        for index, row in enumerate(rows):
            slot = "slot-%02d" % index
            self.assertEqual(row["slotId"], slot)
            self.assertEqual(row["runId"], "run-" + slot)
            self.assertEqual(row["dispatchId"], "d-" + row["memberId"])
            self.assertEqual(row["controllerTerminal"], "term-" + slot)
            self.assertEqual(row["worktree"], str(self.work / "worktrees" / row["memberId"]))
            # A clean scaffold has no changes; that is a measured 0, unlike a usage counter the
            # capture never carried, which stays null.
            self.assertEqual(row["diff"]["filesChanged"], 0)
            self.assertEqual(row["usage"]["coverage"], "unknown")
            self.assertIsNone(row["usage"]["tokens"])

    def test_evaluation_projection_is_absent_when_the_plan_declares_no_evaluator(self):
        document = plan_document(self.work, 1, max_workers=1, controller_limit=1)
        self.scheduler(document, Farm(finish_after=2)).run()
        self.assertFalse((self.state / "evaluation.v1.json").exists())

    def test_evaluation_projection_is_published_when_the_evaluator_answers(self):
        document = plan_document(self.work, 1, max_workers=1, controller_limit=1)
        document["evaluator"] = evaluator_declaration()
        evaluator = FakeEvaluator([submission_row("sub-1", "peer-00", 1.5)])
        result = self.scheduler(document, Farm(finish_after=2), evaluator=evaluator).run()
        self.assertEqual(result["state"], "archived")
        # The projection is written while running and again before the summary; neither write is
        # allowed to fail the trial.
        self.assertIn("trial-16", evaluator.calls)
        projection = json.loads((self.state / "evaluation.v1.json").read_text(encoding="utf-8"))
        self.assertEqual(projection["best"]["submissionId"], "sub-1")
        self.assertEqual(projection["counts"]["eligible"], 1)
        self.assertNotIn("claimed", projection["submissions"][0])
        self.assertFalse(any(gap["code"] == "evaluator_unconfigured"
                             for gap in result["gaps"]))

    def test_a_declared_evaluator_without_a_handle_is_a_gap_not_a_zero(self):
        document = plan_document(self.work, 1, max_workers=1, controller_limit=1)
        document["evaluator"] = evaluator_declaration()
        result = self.scheduler(document, Farm(finish_after=2)).run()
        self.assertTrue(any(gap["code"] == "evaluator_unconfigured"
                            for gap in result["gaps"]))
        self.assertFalse((self.state / "evaluation.v1.json").exists())

    def test_an_over_bound_recovered_admission_is_a_recorded_gap(self):
        # Recovery can hand back admissions over a bound (for example after the bound narrowed).
        # The drain names them instead of leaving them `queued` with no reason.
        document = plan_document(self.work, 1, max_workers=1, controller_limit=1)
        document["evaluator"] = evaluator_declaration()
        result = self.scheduler(document, Farm(finish_after=2),
                                evaluator=OverflowEvaluator([])).run()
        self.assertEqual(result["state"], "archived")
        gaps = [gap for gap in result["gaps"] if gap["code"] == "evaluator_queue_overflow"]
        self.assertEqual(len(gaps), 1)
        self.assertEqual(gaps[0]["submissions"], ["sub-overflow-1"])

    def test_an_unreadable_diff_is_a_gap_and_the_trial_still_archives(self):
        plan_path = self.write_plan()

        def no_git(worktree):
            raise OSError("git unavailable")

        scheduler = Scheduler(
            plan_path=plan_path, state_dir=self.state, launch_id="launch-1",
            control_plane_url="http://127.0.0.1:9", bearer_file=str(self.bearer),
            archive_dir=self.archive, native=FakeNative(), supervisor=Farm(finish_after=2),
            provisioner=FakeProvisioner(self.work), poll_seconds=0,
            sleep=lambda _seconds: None, diff_stat=no_git)
        result = scheduler.run()
        self.assertEqual(result["state"], "archived")
        projection = json.loads((self.state / "members.v1.json").read_text(encoding="utf-8"))
        self.assertIsNone(projection["members"][0]["diff"])
        self.assertIn("diff_summary_unavailable",
                      [gap["code"] for gap in projection["members"][0]["gaps"]])


if __name__ == "__main__":
    unittest.main()
