"""The trial scheduler: reservations, lazy waves, deadlines, teardown and archive.

One scheduler owns one trial (the journal lock is the proof), and it owns exactly the decisions no
Run owner may delegate: which whole team is admitted next, which controller slot exists, when the
trial stops admitting, and in what order quiescence → usage → capture → release → archive happens.
It performs no owner action itself; every Run-scoped effect is in `controller.py`.

Frozen rules implemented here rather than described:

* a team is reserved as a whole; a four-person team is never serialised through two slots;
* controller terminals are created lazily per wave, and unreclaimed controllers are bounded by
  `controllerCapacity`; an unverifiable controller keeps its slot;
* a start whose answer was lost is `unknown`, keeps its worker slots, and is never replaced by a
  second population;
* a grant that expires while its Run is still queued is not renewed and not used;
* the next wave is admitted only after the previous owner's capture, release, retirement and
  terminal reclamation are recorded with evidence;
* a restart reads the journal, the slot logs and the capture rows, so it does not reset a deadline,
  create a second Run, or overwrite earlier failure evidence.

Phases (`Journal` state): prepared → provisioning → running → stopping → quiescent → captured →
released → archived. A failure records its reason and stays in the current state.
"""

import json
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

from coordinator_io import digest, replace_json, write_new

from . import archive as archive_module
from . import candidate
from . import capture as capture_module
from . import controller as controller_module
from . import overview as overview_module
from . import plan as plan_module
from . import provision as provision_module
from . import summary as summary_module
from . import usage as usage_module
from .errors import Refusal, refuse
from .journal import (CONTROLLER_RECLAIMED, RESERVATION_RELEASED, RESERVATION_REQUESTED,
                      AppendLog, ReservationBook, open_journal, peak_workers)
from .native import NativeOutcomeUnknown, read_bearer
from .supervisor import write_assignment

TERMINAL_PHASES = ("awaiting_release", "released", "unresolved", "failed", "owner_unavailable")
# Events that record something the trial could not prove; folded back into the summary on restart.
GAP_EVENTS = {
    "provision_failed": "provision_failed",
    "controller_start_unknown": "controller_start_unknown",
    "controller_start_failed": "controller_start_failed",
    "quiescence_unproven": "quiescence_unproven",
    "release_incomplete": "release_incomplete",
    "archive_failed": "archive_failed",
}

DEFAULT_POLL_SECONDS = 5.0
# The sentinel `--native-control-plane` resolves to: the Runner talks to this execution host's own
# version-matched `orca` CLI, so there is no control-plane URL or bearer file to record. It is a
# private sentinel, not an address, and the journal/summary keep the transport name instead.
NATIVE_CONTROL_PLANE = "orca://local"
# Where the archive step's frozen capture lives, relative to the trial state directory. It is a
# durable artifact, not scratch: a retry verifies and reuses it rather than re-reading the capture.
FREEZE_DIR = "freeze.v1"
# The evaluator's own evidence bundle, captured once after quiescence (not per wave: a per-wave
# read freezes a partial view of a trial whose submissions are still arriving).
EVALUATOR_SUMMARY = "evaluator-summary.json"
# The Worker-facing submit entry the controller hands to each member (#170).
WORKER_ENTRY = Path(__file__).resolve().parent.parent / "peer_evaluator.py"


def _cutoff_reason(reason):
    """The evaluator's own cutoff vocabulary is a short, non-empty string; the scheduler's is not.

    A stop marker carries whatever text the operator's stop recorded, and the store refuses a
    reason over 200 characters. The stored record is append-only evidence, so it is truncated here
    rather than refused: the trial's stop already happened.
    """
    text = reason if isinstance(reason, str) else ""
    text = " ".join(text.split())
    return text[:200] or "cutoff"


class Scheduler:
    def __init__(self, *, plan_path, state_dir, launch_id, control_plane_url, bearer_file,
                 archive_dir, native, supervisor, provisioner=None, evaluator=None,
                 archive_handoff=None,
                 usage_config=None, clock=None, sleep=None, poll_seconds=None,
                 capture_timeout=capture_module.DEFAULT_TIMEOUT, provision_timeout=None,
                 diff_stat=None):
        self.plan_path = Path(plan_path)
        self.state_dir = Path(state_dir).resolve()
        self.launch_id = launch_id
        self.control_plane_url = control_plane_url
        self.bearer_file = bearer_file
        self.archive_dir = Path(archive_dir)
        # The versioned handoff the Runner verified (#168), or None for a legacy start. It is
        # recorded in the journal so "which archive root did this trial use, and on what evidence"
        # is an observation, not a memory of the argv.
        self.archive_handoff = archive_handoff
        self.native = native
        self.supervisor = supervisor
        self.provisioner = provisioner
        self.evaluator = evaluator
        self.usage_config = usage_config or {}
        self._clock = clock or (lambda: datetime.now(timezone.utc))
        self._sleep = sleep or time.sleep
        self.poll_seconds = poll_seconds or DEFAULT_POLL_SECONDS
        self.capture_timeout = capture_timeout
        # Provisioning is bounded separately because it includes the worktree readiness wait: the
        # capture timeout alone would abandon a healthy provisioning step while the runtime is
        # still indexing the new worktrees (issue #173).
        self.provision_timeout = (capture_timeout if provision_timeout is None
                                  else provision_timeout)
        self.diff_stat = diff_stat or overview_module.diff_summary
        self.gaps = []
        self._terminal_handles = {}
        self._captures = {}
        self._last_archive = {"state": "not_run"}
        self._slot_grace = {}
        # Evaluator wiring (issue #170): registration happens once per trial, Run bindings as each
        # controller reports one, and cutoff/drain once per reason. `_evaluator_registered` is the
        # single switch the capture and projection steps consult, so a registration that failed is
        # reported once as a gap instead of turning every later read into `trial_unknown`.
        self._evaluator_registered = False
        self._evaluator_runs = set()
        self._evaluator_cutoffs = set()
        self._evaluator_drains = set()
        self._evaluator_binding_gap = False

    # -- entry -----------------------------------------------------------------------------

    def run(self):
        try:
            document = json.loads(self.plan_path.read_bytes().decode("utf-8"))
        except (UnicodeDecodeError, ValueError):
            refuse("peer_plan_invalid", field="planFile", reason="not_json")
        self.plan = plan_module.validate(document, now=self._clock(),
                                        require_future_deadline=False)
        self.plan_sha256 = plan_module.plan_hash(self.plan)
        self.groups = plan_module.group_members(self.plan)
        self.resolved = plan_module.resolved(self.plan)
        self.working_dir, self.archive_dir = plan_module.resolve_directories(
            str(self.state_dir.parent), str(self.archive_dir))
        self.journal = open_journal(self.state_dir, plan_sha256=self.plan_sha256)
        if self.plan.get("evaluator") and self.evaluator is None:
            self.gaps.append({
                "code": "evaluator_unconfigured",
                "detail": "the plan declares an evaluator and this deployment supplied no "
                          "evaluator root/config; evaluation observation is absent, not zero"})
        with self.journal.holder():
            return self._run()

    def _run(self):
        journal = self.journal
        if journal.state() is None or journal.state() == "prepared":
            self._prepare(journal)
        if journal.state() == "provisioning":
            return self._write_summary(journal.state())
        self.bindings = getattr(self, "bindings", {}) or self._read_bindings(journal)
        self._load_captures(journal)
        self._register_evaluator(journal)
        if journal.state() == "running":
            self._schedule(journal)
        self._quiesce(journal)
        if journal.state() == "quiescent":
            self._capture(journal)
        if journal.state() == "captured":
            self._release(journal)
        if journal.state() == "released":
            self._archive(journal)
        self._write_observation(journal)
        return self._write_summary(journal.state())

    # -- preparation -----------------------------------------------------------------------

    def _prepare(self, journal):
        if journal.state() is None:
            journal.append(state="prepared", event="trial_prepared",
                           details=dict(self._plan_details(),
                                        controlPlane=self._control_plane()))
        if journal.state() == "prepared":
            journal.transition("provisioning", event="provisioning_started",
                               details={"planSha256": self.plan_sha256})
        if journal.state() == "provisioning":
            binding, gap = capture_module.call_bounded(self._provision, self.provision_timeout)
            if gap is not None or binding is None:
                self.gaps.append(dict(gap or {"code": "provision_failed"},
                                      code="provision_failed"))
                journal.append(state="provisioning", event="provision_failed",
                               details={"gap": gap or {"code": "provision_failed"}})
                return
            journal.transition("running", event="provisioned",
                               details={"worktrees": binding["worktrees"],
                                        "manifestSha256": binding["manifest"]["sha256"]})
        self.bindings = self._read_bindings(journal)

    def _plan_details(self):
        return {
            "launchId": self.launch_id,
            "planSha256": self.plan_sha256,
            "resolved": self.resolved,
            "trialId": self.plan["trialId"],
            "workingDir": str(self.working_dir),
            "archiveDir": str(self.archive_dir),
            "archiveHandoff": self.archive_handoff,
            "slots": [{"slotId": self._slot_id(index), "group": group["group"],
                       "members": [member["memberId"] for member in group["members"]]}
                      for index, group in enumerate(self.groups)],
        }

    def _provision(self):
        if self.provisioner is None:
            refuse("peer_provision_unavailable", reason="no_provisioner_configured")
        self.provisioner.verify_baseline(self.plan["baseline"]["baseSha"],
                                         self.plan["baseline"]["scaffoldSha"])
        return self.provisioner.provision(self.plan["members"],
                                          scaffold_sha=self.plan["baseline"]["scaffoldSha"])

    def _read_bindings(self, journal):
        for record in reversed(journal.records()):
            if record.get("event") == "provisioned":
                return {row["memberId"]: row
                        for row in (record.get("details") or {}).get("worktrees", [])}
        return {}

    def _load_captures(self, journal):
        """A restart at `captured` reuses the rows the previous process already wrote.

        Without this, `_summary_document` would see no members and refuse a summary for a trial
        whose capture is already complete.
        """
        for slot in self._slots(journal):
            slot_id = slot["slotId"]
            if slot_id in self._captures:
                continue
            row_path = self.state_dir / "captures" / slot_id / "capture-row.json"
            if not row_path.is_file():
                continue
            try:
                self._captures[slot_id] = json.loads(row_path.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                continue

    def _control_plane(self):
        if self._native_control_plane():
            return {"transport": "orca-cli"}
        if not isinstance(self.control_plane_url, str) or "://" not in self.control_plane_url:
            refuse("peer_control_plane_invalid", reason="absolute_url_required")
        # Only a fingerprint is recorded. The Runner's native calls are the version-matched CLI on
        # the execution host; a direct bearer transport is documented as a D4 gap, and the bearer
        # is never echoed, copied into an environment or written to the journal.
        return {"url": self.control_plane_url, "bearer": read_bearer(self.bearer_file)}

    # -- evaluator wiring (issue #170) -----------------------------------------------------

    def _evaluator_active(self):
        return bool(self.plan.get("evaluator")) and self.evaluator is not None

    def _evaluator_ready(self):
        """Whether the store holds this trial, so a read is evidence instead of `trial_unknown`."""
        return self._evaluator_active() and self._evaluator_registered

    def _evaluator_gap(self, code, detail, **extra):
        row = {"code": code, "detail": detail}
        row.update(extra)
        if any(gap.get("code") == code and gap.get("detail") == detail for gap in self.gaps):
            return
        self.gaps.append(row)

    def _register_evaluator(self, journal):
        """Pin this trial in the evaluator store before any Worker can submit.

        Without this call the store has no trial, so every Worker submission is refused
        `evaluator_trial_unknown` and the closing `archive_summary` refuses for the same reason —
        which is exactly the live failure in issue #170. Registration is replayable: the same
        members, cutoff, pinned baseline and candidate roots re-verify the record instead of
        registering a second trial, so a restart may reach this step again safely.

        A registration that cannot be made is one recorded gap, not a trial failure: the trial still
        runs, but `evaluation` stays absent ("not observed") rather than being reported as zero.
        """
        if not self._evaluator_active() or self._evaluator_registered:
            return
        baseline = self._evaluator_baseline(journal)
        if baseline is None:
            return
        members = [member["memberId"] for member in self.plan["members"]]
        roots = {}
        for member_id in members:
            path = (self.bindings.get(member_id) or {}).get("path")
            if not path:
                self._evaluator_gap("evaluator_registration_failed",
                                    "candidate_root_unavailable", memberId=member_id)
                return
            roots[member_id] = path
        try:
            result = self.evaluator.register_trial(
                trial_id=self.plan["trialId"], members=members,
                cutoff_at=self.plan["limits"]["trialDeadlineAt"],
                baseline_root=baseline["path"], candidate_roots=roots)
        except Refusal as refusal:
            self._evaluator_gap("evaluator_registration_failed", refusal.code)
            journal.append(state=journal.state(), event="evaluator_registration_failed",
                           details={"code": refusal.code})
            return
        self._evaluator_registered = True
        journal.append(state=journal.state(), event="evaluator_trial_registered",
                       details={"trialId": self.plan["trialId"],
                                "replayed": result.get("replayed") is True,
                                "baselineHash": (result.get("trial") or {}).get("baselineHash"),
                                "members": members})

    def _evaluator_baseline(self, journal):
        """The pinned scaffold as an ordinary directory the evaluator can pin and re-read.

        A member's provisioned worktree is the wrong source: the Worker edits it, and registration
        replay re-reads the baseline, so the next wave would see a changed scaffold and refuse
        `evaluator_trial_conflict`. The copy is made once (`git archive`, so exactly the pinned
        commit and no `.git` link file) and reused on a restart only while its content still hashes
        to what was recorded. Provisioning does not create it: a trial without an evaluator needs no
        baseline copy at all.
        """
        target = self.working_dir / provision_module.BASELINE_DIR
        recorded = None
        for record in reversed(journal.records()):
            if record.get("event") == "evaluator_baseline_prepared":
                recorded = record.get("details") or {}
                break
        if recorded and recorded.get("path") == str(target) and target.is_dir():
            # Re-verifying the recorded copy is a *read* of an input that a restart no longer
            # controls: a symlink, a special file or an unreadable directory now raises the same
            # refusal `tree_files` uses. That is one registration gap, not a failure of the run.
            try:
                current = candidate.manifest_hash(
                    candidate.manifest_of(candidate.tree_files(str(target))))
            except Refusal as refusal:
                self._evaluator_gap("evaluator_registration_failed", refusal.code)
                journal.append(state=journal.state(), event="evaluator_registration_failed",
                               details={"code": refusal.code, "stage": "baseline"})
                return None
            except OSError:
                self._evaluator_gap("evaluator_registration_failed", "baseline_read_failed")
                return None
            if current == recorded.get("sha256"):
                return recorded
            self._evaluator_gap("evaluator_registration_failed", "baseline_copy_changed")
            return None
        try:
            prepared = provision_module.materialize_scaffold(
                self.plan["baseline"]["repo"], self.plan["baseline"]["scaffoldSha"], target)
        except Refusal as refusal:
            self._evaluator_gap("evaluator_registration_failed", refusal.code)
            journal.append(state=journal.state(), event="evaluator_registration_failed",
                           details={"code": refusal.code, "stage": "baseline"})
            return None
        except OSError:
            # A missing `git` is an environment failure, not a bad scaffold; no path is echoed.
            self._evaluator_gap("evaluator_registration_failed", "scaffold_copy_failed")
            return None
        journal.append(state=journal.state(), event="evaluator_baseline_prepared",
                       details=prepared)
        return prepared

    def _bind_evaluator_run(self, journal, slot, observation):
        """Record the Run this slot's controller created, so its members may submit.

        A trial is one plan but many Runs (Board OFF is one Run per peer), and the Run id exists
        only after the controller creates it. The binding is what turns "this member of this Run"
        into a membership the store can check.
        """
        if not self._evaluator_ready():
            return
        run_id = (observation or {}).get("runId") if isinstance(observation, dict) else None
        if not isinstance(run_id, str) or not run_id:
            return
        key = (slot["slotId"], run_id)
        if key in self._evaluator_runs:
            return
        self._evaluator_runs.add(key)
        try:
            result = self.evaluator.bind_run(trial_id=self.plan["trialId"], run_id=run_id,
                                             members=list(slot["members"]))
        except Refusal as refusal:
            self._evaluator_gap("evaluator_run_unbound", refusal.code, slotId=slot["slotId"])
            journal.append(state=journal.state(), event="evaluator_run_bind_failed",
                           details={"slotId": slot["slotId"], "runId": run_id,
                                    "code": refusal.code})
            return
        journal.append(state=journal.state(), event="evaluator_run_bound",
                       details={"slotId": slot["slotId"], "runId": run_id,
                                "members": list(result["members"]),
                                "replayed": result.get("replayed") is True})

    def _record_evaluator_cutoff(self, journal, reason, *, members=None):
        """Fence the store at the same cutoff the controllers were given.

        A trial-wide cutoff (deadline or stop marker) fences every member; a per-slot watchdog
        fences that slot's members only, because the trial keeps admitting other slots.
        """
        if not self._evaluator_ready():
            return
        reason = _cutoff_reason(reason)
        for member in ([None] if members is None else list(members)):
            key = ("trial", None) if member is None else ("member", member)
            if key in self._evaluator_cutoffs:
                continue
            self._evaluator_cutoffs.add(key)
            try:
                result = self.evaluator.cutoff(trial_id=self.plan["trialId"], reason=reason,
                                               member_id=member)
            except Refusal as refusal:
                self._evaluator_gap("evaluator_cutoff_failed", refusal.code, memberId=member)
                continue
            journal.append(state=journal.state(), event="evaluator_cutoff_recorded",
                           details={"scope": result.get("scope"), "memberId": member,
                                    "reason": reason})

    def _drain_evaluator(self, journal, reason):
        """Evaluate admitted submissions once the cutoff has stopped acceptance.

        The admission queue is not shared memory: a Worker submits through its own entry process,
        so the trusted side rebuilds the queue from the store (`recover`) before draining instead of
        assuming this process admitted those submissions. `recover` never re-runs a `running`
        evaluation; such a record becomes `unknown` evidence.

        Bounded by the plan's `evaluatorDrainMs`: draining never extends research time, and a drain
        that cannot finish inside its budget is a recorded gap, not an unbounded wait.
        """
        if not self._evaluator_ready() or reason in self._evaluator_drains:
            return
        self._evaluator_drains.add(reason)
        budget_ms = self.plan["limits"]["evaluatorDrainMs"]
        budget = float(budget_ms) / 1000.0
        if budget <= 0:
            self._evaluator_gap("evaluator_drain_skipped", "zero_budget", reason=reason)
            journal.append(state=journal.state(), event="evaluator_drain_skipped",
                           details={"reason": reason, "budgetMs": budget_ms})
            return
        recovered, gap = capture_module.call_bounded(self.evaluator.recover, budget)
        if gap is not None or recovered is None:
            code = (gap or {}).get("code") or "no_result"
            self._evaluator_gap("evaluator_recover_failed", code)
            journal.append(state=journal.state(), event="evaluator_recover_failed",
                           details={"reason": reason, "code": code})
            return
        requeued = list(recovered.get("requeued") or [])
        if recovered.get("unknown"):
            self._evaluator_gap("evaluator_evaluation_unknown", "restarted_while_running",
                                submissions=sorted(recovered["unknown"])[:8])
        # Admission enforces the bound against the store (`Evaluator._admission_check`), so this
        # should be empty. It is not silently dropped if it is not: a submission left over the
        # bound on recovery is named as a gap instead of staying `queued` with no reason.
        already = list(recovered.get("already") or [])
        if already:
            self._evaluator_gap("evaluator_queue_overflow", "recovered_over_bound",
                                submissions=sorted(already)[:8])
            journal.append(state=journal.state(), event="evaluator_queue_overflow",
                           details={"reason": reason, "submissions": sorted(already)[:32]})
        value, gap = capture_module.call_bounded(
            lambda: self.evaluator.drain(reason=reason), budget)
        if gap is not None or value is None:
            code = (gap or {}).get("code") or "no_result"
            self._evaluator_gap("evaluator_drain_failed", code, reason=reason)
            journal.append(state=journal.state(), event="evaluator_drain_failed",
                           details={"reason": reason, "code": code})
            return
        journal.append(state=journal.state(), event="evaluator_drained",
                       details={"reason": reason, "requeued": len(requeued),
                                "processed": len(value.get("processed") or [])})

    def _capture_evaluator(self, journal):
        """Freeze the evaluator's own bundle into the capture, once, after quiescence.

        Reading it per wave (the previous shape) froze the first wave's partial view into every
        later archive: submissions from the remaining waves were still arriving, so the archived
        `evaluation` looked empty in a trial that had evaluated them. One read at the state level
        describes the trial the archive is about.
        """
        if not self._evaluator_ready():
            return
        # Draining belongs to the step that archives the evaluation, not only to the state
        # transition: a process that restarts at `quiescent` after a crash still has to drain
        # before it reads, and `_evaluator_drains` makes the repeat a no-op.
        self._drain_evaluator(journal, "quiesce")
        summary, gap = capture_module.call_bounded(
            lambda: self.evaluator.archive_summary(trial_id=self.plan["trialId"]),
            self.capture_timeout)
        if gap is not None or summary is None:
            code = (gap or {}).get("code") or "no_summary"
            self._evaluator_gap("evaluator_capture_failed", code)
            journal.append(state=journal.state(), event="evaluator_capture_failed",
                           details={"code": code})
            return
        directory = self.state_dir / "captures"
        directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        target = directory / EVALUATOR_SUMMARY
        if not target.exists():
            write_new(target, capture_module.json_bytes(summary))
        journal.append(state=journal.state(), event="evaluator_summary_captured",
                       details={"submissions": len(summary.get("submissions") or [])})

    def _captured_evaluator(self):
        target = self.state_dir / "captures" / EVALUATOR_SUMMARY
        if not target.is_file():
            return None
        try:
            return json.loads(target.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return None

    def _evaluator_assignment(self):
        """The binding a controller writes into each member's worktree before dispatching it.

        A Worker cannot invent its own member id or Run id, and the evaluator root/config are
        deployment inputs rather than plan fields, so the Run owner hands them over. What is
        handed over is identity and locators only: no score, no cutoff decision, no hidden path.
        """
        if not self._evaluator_ready():
            return None
        config_path = getattr(self.evaluator, "config_path", None)
        if not config_path:
            if not self._evaluator_binding_gap:
                self._evaluator_binding_gap = True
                self._evaluator_gap("evaluator_worker_entry_unavailable",
                                    "config_path_unrecorded")
            return None
        return {"trialId": self.plan["trialId"], "root": str(self.evaluator.root),
                "config": str(config_path), "entry": str(WORKER_ENTRY),
                "python": sys.executable}

    # -- scheduling and per-wave teardown --------------------------------------------------

    @staticmethod
    def _slot_id(index):
        return "slot-%02d" % index

    def _slots(self, journal):
        for record in journal.records():
            if record.get("event") == "trial_prepared":
                return (record.get("details") or {}).get("slots", [])
        return self._plan_details()["slots"]

    def _started_slots(self, journal):
        started = {}
        for record in journal.records():
            details = record.get("details") or {}
            event = record.get("event")
            if event == "controller_started":
                started[details.get("slotId")] = details
                if details.get("terminal"):
                    self._terminal_handles[details.get("slotId")] = details["terminal"]
            elif event in ("group_skipped", "group_not_started"):
                started.setdefault(details.get("slotId"), "skipped")
        return started

    def _torn_down(self, journal):
        return {record.get("details", {}).get("slotId")
                for record in journal.records()
                if record.get("event") == "group_torn_down"}

    def _schedule(self, journal):
        while journal.state() == "running":
            self._write_observation(journal)
            started = self._started_slots(journal)
            torn = self._torn_down(journal)
            for slot in self._slots(journal):
                marker = started.get(slot["slotId"])
                if marker in (None, "skipped") or slot["slotId"] in torn:
                    continue
                observation = self.supervisor.observe(slot["slotId"])
                # The controller creates its Run; the store may only accept that Run's members
                # once this binding exists, so it is recorded as soon as the Run is observable.
                self._bind_evaluator_run(journal, slot, observation)
                if observation.get("phase") in TERMINAL_PHASES:
                    self._teardown_slot(journal, slot, observation)
            started = self._started_slots(journal)
            torn = self._torn_down(journal)
            if all(started.get(slot["slotId"]) in ("skipped",) or slot["slotId"] in torn
                   for slot in self._slots(journal)):
                return
            now = self._clock()
            self._expire_watchdogs(journal, started, torn, now)
            started = self._started_slots(journal)
            torn = self._torn_down(journal)
            if all(started.get(slot["slotId"]) == "skipped" or slot["slotId"] in torn
                   for slot in self._slots(journal)):
                return
            stop = self._stop_marker()
            if stop is not None or now >= self._deadline():
                self._begin_cutoff(journal, stop)
                self._sleep(self.poll_seconds)
                continue
            next_slot = self._next_slot(journal, started, torn)
            if next_slot is None or not self._fits(ReservationBook(journal.records()), next_slot):
                self._sleep(self.poll_seconds)
                continue
            grant = plan_module.read_grant_ref(self._grant_ref(next_slot["group"]))
            shown = self.native.grant_show(grant["grantId"])
            if not (shown.get("state") or {}).get("valid"):
                # Queued grant expired or revoked: not renewed, not used. No terminal was created
                # under it, so this skip costs no slot.
                journal.append(state="running", event="group_skipped",
                               details={"slotId": next_slot["slotId"],
                                        "reason": "grant_unavailable",
                                        "grantId": grant["grantId"]})
                continue
            self._start_slot(journal, next_slot)
            self._sleep(self.poll_seconds)

    def _begin_cutoff(self, journal, stop):
        reason = (stop or {}).get("reason") or "trial_deadline"
        started = self._started_slots(journal)
        for slot in self._slots(journal):
            if slot["slotId"] not in started:
                journal.append(state="running", event="group_not_started",
                               details={"slotId": slot["slotId"], "reason": reason})
        for slot in self._slots(journal):
            if started.get(slot["slotId"]) in (None, "skipped"):
                continue
            if not self._cutoff_sent(journal, slot["slotId"]):
                self.supervisor.request_cutoff(slot["slotId"], reason=reason)
                journal.append(state="running", event="cutoff_requested",
                               details={"slotId": slot["slotId"], "reason": reason})
        # The same instant fences the evaluator store: a submission accepted after this point would
        # be ineligible anyway, so the store refuses it instead of queueing work nobody will score.
        self._record_evaluator_cutoff(journal, reason)

    def _expire_watchdogs(self, journal, started, torn, now):
        """Bound a controller that stopped reporting without a stop request.

        The watchdog is derived from the recorded `controller_started` time, not from "now", so a
        restart does not extend it. Expiry requests the same cutoff intent a deadline would; when
        the grace window passes without quiescence the group is marked unresolved and its
        reservation is **kept** — capacity is not recovered by forgetting it.
        """
        for slot in self._slots(journal):
            marker = started.get(slot["slotId"])
            if marker in (None, "skipped") or slot["slotId"] in torn:
                continue
            started_at = marker.get("startedAt") if isinstance(marker, dict) else None
            if not started_at:
                continue
            limit = self._watchdog_at(started_at)
            if now < limit:
                continue
            if not self._cutoff_sent(journal, slot["slotId"]):
                self.supervisor.request_cutoff(slot["slotId"], reason="watchdog")
                journal.append(state="running", event="cutoff_requested",
                               details={"slotId": slot["slotId"], "reason": "watchdog"})
            # A slot-specific expiry fences only that slot's members; the trial keeps admitting
            # the other slots, so this must not become a trial-wide cutoff.
            self._record_evaluator_cutoff(journal, "watchdog", members=slot["members"])
            grace = self._slot_grace.setdefault(slot["slotId"], now + self._grace_window())
            if now > grace:
                self.gaps.append({"code": "group_watchdog_expired",
                                  "slotId": slot["slotId"]})
                journal.append(state="running", event="release_incomplete",
                               details={"slotId": slot["slotId"],
                                        "reason": "group_watchdog_expired"})
                journal.append(state="running", event="group_torn_down",
                               details={"slotId": slot["slotId"], "reason": "unresolved"})

    def _watchdog_at(self, started_at):
        return (datetime.fromisoformat(started_at)
                + timedelta(milliseconds=self.plan["limits"]["startupTimeoutMs"]
                            + self.plan["limits"]["perWorkerDurationMs"])
                + self._grace_window())

    def _grace_window(self):
        return timedelta(milliseconds=self.plan["limits"]["stopGraceMs"]
                         + self.plan["limits"]["evaluatorDrainMs"])

    def _fits(self, book, slot):
        return (book.worker_slots_used() + len(slot["members"]) <= self.resolved["workerLimit"]
                and book.controller_slots_used() < self.resolved["controllerCapacity"])

    def _next_slot(self, journal, started, torn):
        # An unknown controller start is not in `started` (its terminal handle is unknown), but its
        # reservation is still outstanding: re-reserving it would append a second
        # `reservation_requested` and `ReservationBook` refuses that as `peer_reservation_duplicate`.
        # Skip any slot that already holds an active reservation or was already torn down.
        active = ReservationBook(journal.records()).active()
        for slot in self._slots(journal):
            slot_id = slot["slotId"]
            if slot_id in started or slot_id in torn or slot_id in active:
                continue
            return slot
        return None

    def _start_slot(self, journal, slot):
        journal.append(state="running", event=RESERVATION_REQUESTED,
                       details={"reservationId": slot["slotId"],
                                "members": slot["members"], "controllerSlot": True,
                                "group": slot["group"]})
        assignment = self._assignment(slot)
        try:
            path = write_assignment(assignment)
            result = self.supervisor.start(
                assignment=assignment, assignment_path=path,
                worktree_selector=self._controller_worktree(slot),
                title="%s/%s" % (self.plan["trialId"], slot["group"]))
        except NativeOutcomeUnknown as unknown:
            # The terminal may exist. The reservation stays, so the slot and the controller
            # capacity stay occupied until a positive reconcile says otherwise.
            journal.append(state="running", event="controller_start_unknown",
                           details={"slotId": slot["slotId"], "reason": unknown.code,
                                    "reservationKept": True})
            self.gaps.append({"code": "controller_start_unknown",
                              "slotId": slot["slotId"]})
            return
        except Refusal as refusal:
            journal.append(state="running", event="controller_start_failed",
                           details={"slotId": slot["slotId"], "code": refusal.code})
            self.gaps.append({"code": "controller_start_failed",
                              "slotId": slot["slotId"], "detail": refusal.code})
            # A refusal happens before a terminal exists, so nothing can be running: that is
            # positive evidence, and only this case releases the reservation.
            self._release_reservation(journal, slot["slotId"],
                                      evidence={"controllerTerminal": "absent",
                                                "run": "not_created",
                                                "reason": refusal.code})
            journal.append(state="running", event="group_torn_down",
                           details={"slotId": slot["slotId"], "reason": "start_failed"})
            return
        journal.append(state="running", event="controller_started",
                       details={"slotId": slot["slotId"], **result})
        if result.get("terminal"):
            self._terminal_handles[slot["slotId"]] = result["terminal"]

    def _assignment(self, slot):
        members = []
        for member in self._group(slot["group"])["members"]:
            binding = self.bindings.get(member["memberId"]) or {}
            if not binding:
                refuse("peer_provision_missing", memberId=member["memberId"])
            members.append({"memberId": member["memberId"], "order": member["order"],
                            "worktree": binding["path"], "selector": binding["selector"]})
        return {
            "schemaVersion": 1,
            "slotId": slot["slotId"],
            "trialId": self.plan["trialId"],
            "planSha256": self.plan_sha256,
            "planFile": str(self.plan_path),
            "group": slot["group"],
            "members": members,
            "workingDir": str(self.working_dir),
            "archiveDir": str(self.archive_dir),
            "stateDir": str(self.state_dir),
            "slotDir": str(self.state_dir / "slots" / slot["slotId"]),
            "board": {"enabled": bool(self.plan["board"]["enabled"])},
            "evaluator": self._evaluator_assignment(),
            "createdAt": self._clock().isoformat(),
        }

    def _controller_worktree(self, slot):
        for member in self._group(slot["group"])["members"]:
            binding = self.bindings.get(member["memberId"])
            if binding:
                return binding["selector"]
        refuse("peer_provision_missing", group=slot["group"])

    def _group(self, name):
        for group in self.groups:
            if group["group"] == name:
                return group
        refuse("peer_assignment_invalid", group=name)

    def _grant_ref(self, group_name):
        return self._group(group_name)["grantRef"]

    def _deadline(self):
        return datetime.fromisoformat(self.plan["limits"]["trialDeadlineAt"])

    def _stop_marker(self):
        path = self.state_dir / "stop.v1.json"
        if not path.is_file():
            return None
        try:
            return json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {"reason": "unreadable_stop_marker"}

    def _cutoff_sent(self, journal, slot_id):
        return any(record.get("event") == "cutoff_requested"
                   and (record.get("details") or {}).get("slotId") == slot_id
                   for record in journal.records())

    # -- one wave's teardown ---------------------------------------------------------------

    def _teardown_slot(self, journal, slot, observation):
        capture = self._capture_slot(journal, slot, observation)
        self.supervisor.request_release(slot["slotId"])
        released, gap = self._await_release(slot)
        if gap is not None:
            # `_await_release` already waited the full grace window. The group is done for
            # scheduling purposes, its evidence stays a gap, and its reservation is kept: an
            # unverifiable owner still occupies its slot.
            self.gaps.append(dict(gap, slotId=slot["slotId"]))
            journal.append(state="running", event="release_incomplete",
                           details={"slotId": slot["slotId"], "reason": gap["code"]})
            journal.append(state="running", event="group_torn_down",
                           details={"slotId": slot["slotId"], "reason": "unresolved"})
            return
        terminal = self._terminal_handles.get(slot["slotId"])
        reclaim, gap = capture_module.call_bounded(
            lambda: self.supervisor.reclaim(slot["slotId"], terminal=terminal),
            self.capture_timeout)
        if gap is not None or reclaim is None:
            gap = dict(gap or {"code": "controller_reclaim_failed"})
            self.gaps.append(dict(gap, slotId=slot["slotId"]))
            # Name the native verdict: a generic "unproven" hides whether the terminal was live,
            # unverifiable or never addressed, and the loop below retries on that same answer.
            journal.append(state="running", event="release_incomplete",
                           details={"slotId": slot["slotId"],
                                    "reason": gap.get("code") or "controller_reclaim_unproven",
                                    "detail": gap.get("detail") or gap.get("verdict")})
            return
        journal.append(state="running", event=CONTROLLER_RECLAIMED,
                       details={"reservationId": slot["slotId"], "evidence": reclaim})
        self._release_reservation(journal, slot["slotId"], evidence={
            "capture": capture["manifestSha256"],
            "released": sorted((released or {}).get("released") or {}),
            "controllerReclaimed": reclaim.get("ptyKilled") is True,
        })
        journal.append(state="running", event="group_torn_down",
                       details={"slotId": slot["slotId"]})

    def _await_release(self, slot):
        deadline = self._clock() + self._grace_window()
        while True:
            # Ask once before checking the clock: a zero grace window still means "ask now", not
            # "give up without looking".
            observation = self.supervisor.observe(slot["slotId"])
            if observation.get("phase") == "released":
                return observation, None
            if observation.get("phase") == "unresolved":
                # A terminal observation is not a release: the controller could not prove it, so the
                # reservation is kept and the group is recorded as unresolved, never as archived.
                return observation, {"code": "release_unproven",
                                     "detail": "the controller reported the group unresolved"}
            if self._clock() >= deadline:
                return None, {"code": "release_unproven",
                              "detail": "the controller did not report a release inside "
                                        "the grace window"}
            self._sleep(self.poll_seconds)

    def _release_reservation(self, journal, slot_id, *, evidence):
        ReservationBook(journal.records()).release(slot_id, evidence=evidence)
        journal.append(state=journal.state(), event=RESERVATION_RELEASED,
                       details={"reservationId": slot_id, "evidence": evidence})

    # -- capture ---------------------------------------------------------------------------

    def _capture_slot(self, journal, slot, observation=None):
        if slot["slotId"] in self._captures:
            return self._captures[slot["slotId"]]
        directory = self.state_dir / "captures" / slot["slotId"]
        row_path = directory / "capture-row.json"
        if row_path.is_file():
            row = json.loads(row_path.read_text(encoding="utf-8"))
            self._captures[slot["slotId"]] = row
            return row
        # `worker_usage_preserve.py` requires its output directory to exist before it runs; the
        # bundle writer would create it only later, so create it here first.
        usage_dir = directory / "usage"
        usage_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        observation = observation or self.supervisor.observe(slot["slotId"])
        assignment = self._assignment(slot)
        files = {}
        usage_rows = {}
        members = []
        for member in assignment["members"]:
            member_id = member["memberId"]
            dispatch = (observation.get("members") or {}).get(member_id) or {}
            evidence, gap = capture_module.call_bounded(
                lambda member=member: capture_module.git_evidence(member["worktree"]),
                self.capture_timeout)
            if gap is not None:
                self.gaps.append(dict(gap, code="code_capture_failed", memberId=member_id))
                evidence = None
            else:
                files["git/%s/diff.patch" % member_id] = evidence["diff"]
                files["git/%s/head.txt" % member_id] = evidence["head"] + "\n"
                files["git/%s/status.txt" % member_id] = evidence["status"]
                files["git/%s/untracked.json" % member_id] = \
                    capture_module.json_bytes(evidence["untracked"])
            usage_output = usage_dir / ("%s.receipt.json" % member_id)
            usage = usage_module.capture_pre_release(
                run_id=observation.get("runId") or "",
                dispatch_id=dispatch.get("dispatchId") or "",
                output_path=usage_output,
                config=self.usage_config, timeout=self.capture_timeout)
            usage_rows[member_id] = usage
            if usage_output.is_file() and not usage_output.is_symlink():
                # The preserve script writes its own receipt; carry it into the manifest instead of
                # overwriting it with the summary document.
                files["usage/%s.receipt.json" % member_id] = usage_output.read_bytes()
            files["usage/%s.json" % member_id] = capture_module.json_bytes(usage)
            members.append({"memberId": member_id, "runId": observation.get("runId"),
                            "dispatchId": dispatch.get("dispatchId"),
                            "dispatchState": dispatch.get("state"),
                            "launch": dispatch.get("launch"),
                            "worktree": member["worktree"], "evidence": evidence})
        board = None
        if self.plan["board"]["enabled"] and observation.get("runId"):
            board = capture_module.board_export(self.native, observation["runId"],
                                                timeout=self.capture_timeout)
            files["board/export.json"] = capture_module.json_bytes(board)
            for gap in board["gaps"]:
                self.gaps.append(dict(gap, slotId=slot["slotId"]))
        manifest = capture_module.write_bundle(directory, files)
        row = {"slot": slot, "manifest": manifest,
               "manifestSha256": digest(capture_module.json_bytes(manifest)),
               "members": members, "usage": usage_rows, "board": board,
               "directory": str(directory)}
        replace_json(row_path, row)
        self._captures[slot["slotId"]] = row
        return row

    def _capture(self, journal):
        """State-level transition; every wave's capture already happened during scheduling."""
        started = self._started_slots(journal)
        for slot in self._slots(journal):
            if started.get(slot["slotId"]) in (None, "skipped"):
                continue
            if slot["slotId"] not in self._captures:
                self._capture_slot(journal, slot)
        self._capture_evaluator(journal)
        journal.transition("captured", event="capture_complete",
                           details={"captures": {slot: row["manifestSha256"]
                                                 for slot, row in self._captures.items()}})

    def _quiesce(self, journal):
        if journal.state() == "running":
            journal.transition("stopping", event="trial_stopping",
                               details={"reason": "schedule_complete"})
        if journal.state() == "stopping":
            unresolved = [slot["slotId"] for slot in self._slots(journal)
                          if self._started_slots(journal).get(slot["slotId"])
                          not in (None, "skipped")
                          and slot["slotId"] not in self._torn_down(journal)]
            if unresolved:
                self.gaps.append({"code": "quiescence_unproven", "slots": sorted(unresolved)})
                journal.append(state="stopping", event="quiescence_unproven",
                               details={"slots": sorted(unresolved)})
            # Acceptance is over (every slot that could submit has been stopped and released), so
            # this is the point where the queue is drained: bounded by `evaluatorDrainMs`, and
            # before the capture that archives the results.
            self._drain_evaluator(journal, "quiesce")
            journal.transition("quiescent", event="quiescent",
                               details={"gapCount": len(self.gaps)})

    # -- release of anything a restart left behind -----------------------------------------

    def _release(self, journal):
        """Nothing normally remains; a restart can still find a capture without a release."""
        started = self._started_slots(journal)
        torn = self._torn_down(journal)
        failures = []
        for slot in self._slots(journal):
            if started.get(slot["slotId"]) in (None, "skipped"):
                continue
            if slot["slotId"] in torn:
                continue
            self.supervisor.request_release(slot["slotId"])
            observation, gap = self._await_release(slot)
            if gap is not None:
                failures.append(slot["slotId"])
                self.gaps.append(dict(gap, slotId=slot["slotId"]))
                continue
            terminal = self._terminal_handles.get(slot["slotId"])
            reclaim, gap = capture_module.call_bounded(
                lambda slot=slot, terminal=terminal: self.supervisor.reclaim(
                    slot["slotId"], terminal=terminal), self.capture_timeout)
            if gap is not None or reclaim is None:
                failures.append(slot["slotId"])
                self.gaps.append(dict(gap or {"code": "controller_reclaim_failed"},
                                      slotId=slot["slotId"]))
                continue
            journal.append(state="captured", event=CONTROLLER_RECLAIMED,
                           details={"reservationId": slot["slotId"], "evidence": reclaim})
            self._release_reservation(journal, slot["slotId"], evidence={
                "released": sorted((observation or {}).get("released") or {}),
                "controllerReclaimed": reclaim.get("ptyKilled") is True})
        if failures:
            journal.append(state="captured", event="release_incomplete",
                           details={"slots": failures})
            return
        journal.transition("released", event="release_complete",
                           details={"gapCount": len(self.gaps)})

    # -- archive ---------------------------------------------------------------------------

    def _archive(self, journal):
        capture_dir = self.state_dir / "captures"
        capture_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        active = sorted(ReservationBook(journal.records()).active())
        if active:
            # Copying evidence is fine, but calling the trial archived while a controller or its
            # Workers may still exist would be a completion claim this Runner cannot make.
            self.gaps.append({"code": "unreleased_reservation", "slots": active})
        frozen_dir = self.state_dir / FREEZE_DIR
        if not archive_module.has_freeze(frozen_dir):
            # Only the *first* attempt writes the summary into the capture. A summary left by an
            # earlier process is kept byte for byte: those bytes are evidence, and regenerating it
            # would turn "archive the attempt that ran" into "archive a document written later".
            summary_path = capture_dir / "trial-summary.json"
            if not summary_path.is_file():
                summary_module.write(summary_path, self._summary_document(journal))
        try:
            # The freeze is the boundary the archive can be trusted from: it proves the file set
            # and every digest once, persists them, and every later step — including a retry after
            # a crash — reads that snapshot instead of the live capture directory. The report and
            # the member list are rendered *from the frozen summary* by `archive_capture`, so the
            # archived prose cannot describe a summary other than the one beside it.
            freeze = archive_module.open_freeze(capture_dir, frozen_dir)
            changed = freeze["changed"]
            if changed.get("paths") or changed.get("reason"):
                # A retry found the live capture no longer matching the frozen bytes. The archive
                # stays the frozen evidence (that is what an existing archive directory holds), but
                # the divergence is named instead of being quietly absorbed.
                self.gaps.append({"code": "capture_changed_after_freeze",
                                  "paths": changed.get("paths")[:8],
                                  "reason": changed.get("reason")})
                journal.append(state="released", event="capture_changed_after_freeze",
                               details={"state": freeze["state"],
                                        "paths": changed.get("paths")[:8],
                                        "reason": changed.get("reason")})
            receipt = archive_module.archive_capture(
                self.archive_dir, trial_id=self.plan["trialId"],
                title="peer trial %s" % self.plan["trialId"], files=freeze["files"])
        except (ValueError, OSError) as error:  # Refusal, delivery_archive ValueError, disk I/O
            code = getattr(error, "code", None) or str(error)
            self._last_archive = {"state": "failed", "detail": code}
            self.gaps.append({"code": "archive_failed", "detail": code})
            journal.append(state="released", event="archive_failed", details={"code": code})
            return
        self._last_archive = {"state": receipt["state"], "path": receipt["path"],
                              "name": receipt["name"], "retry": receipt.get("retry")}
        if active:
            journal.append(state="released", event="archive_held_unreleased",
                           details={"slots": active, "archive": self._last_archive})
            return
        journal.transition("archived", event="archived", details=self._last_archive)

    # -- observation projections (D7 / M5, design §3.5C) ----------------------------------

    def _write_observation(self, journal):
        """Publish both projections. A projection failure is a gap, never a trial failure."""
        self._write_members(journal)
        self._write_evaluation()

    def _write_members(self, journal):
        try:
            document = overview_module.member_rows(
                plan=self.plan, plan_sha256=self.plan_sha256,
                bindings=getattr(self, "bindings", {}) or {},
                slots=self._slots(journal), slot_logs=self._slot_logs(journal),
                terminal_handles=self._terminal_handles, captures=self._captures,
                diff_stat=self.diff_stat, observed_at=self._clock().isoformat())
            overview_module.write(self.state_dir, overview_module.MEMBERS_FILE, document)
        except (OSError, ValueError) as error:
            self._note_observation_gap("members_projection_failed", error)

    def _write_evaluation(self):
        if not self._evaluator_ready():
            return
        summary, gap = capture_module.call_bounded(
            lambda: self.evaluator.archive_summary(trial_id=self.plan["trialId"]),
            self.capture_timeout)
        if gap is not None or summary is None:
            self._note_observation_gap("evaluation_projection_failed",
                                       gap or {"code": "no_summary"})
            return
        try:
            document = overview_module.evaluation_document(
                plan=self.plan, plan_sha256=self.plan_sha256, summary=summary,
                observed_at=self._clock().isoformat())
            overview_module.write(self.state_dir, overview_module.EVALUATION_FILE, document)
        except (OSError, ValueError) as error:
            self._note_observation_gap("evaluation_projection_failed", error)

    def _slot_logs(self, journal):
        """Each controller's own slot log, read as evidence; a torn tail is already skipped."""
        return {slot["slotId"]: AppendLog(
            self.state_dir / "slots" / slot["slotId"] / controller_module.SLOT_LOG).read()
            for slot in self._slots(journal)}

    def _note_observation_gap(self, code, error):
        if any(gap.get("code") == code for gap in self.gaps):
            return
        detail = getattr(error, "code", None) or type(error).__name__
        self.gaps.append({"code": code, "detail": str(detail)[:200]})

    # -- summary ---------------------------------------------------------------------------

    def _summary_document(self, journal):
        records = journal.records()
        started = self._started_slots(journal)
        rows = []
        usage_by_member = {}
        controller_gaps = []
        for slot in self._slots(journal):
            if started.get(slot["slotId"]) in (None, "skipped"):
                for member_id in slot["members"]:
                    usage_by_member[member_id] = {
                        "final": False, "coverage": "unknown", "receipt": None,
                        "gaps": ["member_not_started"]}
                    rows.append(summary_module.member_row(
                        member=self._member(member_id),
                        binding=self.bindings.get(member_id) or {}, run_id=None,
                        controller_terminal=None, dispatch={},
                        usage=usage_by_member[member_id], release={"state": "none"},
                        evidence=None, gaps=["member_not_started"]))
                continue
            capture_row = self._captures.get(slot["slotId"]) or {}
            observation = self.supervisor.observe(slot["slotId"])
            # A gap the controller recorded (an unproven launch or stop, an unreadable mailbox) is a
            # fact about this trial; the summary and the archive report must name it instead of
            # leaving it only in the slot log.
            controller_gaps.extend(observation.get("gaps") or [])
            for member in capture_row.get("members", []):
                member_id = member["memberId"]
                usage = (capture_row.get("usage") or {}).get(member_id) or {}
                usage_by_member[member_id] = usage
                rows.append(summary_module.member_row(
                    member=self._member(member_id),
                    binding=self.bindings.get(member_id) or {},
                    run_id=member.get("runId"),
                    controller_terminal=self._terminal_handles.get(slot["slotId"]),
                    dispatch={"dispatchId": member.get("dispatchId"),
                              "state": member.get("dispatchState")},
                    launch=member.get("launch"),
                    usage=usage,
                    release=(observation.get("released") or {}).get(member_id)
                    or {"state": "unknown"},
                    evidence=member.get("evidence"), gaps=[]))
        book = ReservationBook(records)
        peak, peak_controllers = peak_workers(records)
        gaps = list(self.gaps) + self._journal_gaps(records) + controller_gaps
        return summary_module.build(
            plan=self.plan, plan_sha256=self.plan_sha256, launch_id=self.launch_id,
            state=journal.state(), resolved=self.resolved,
            started_at=(records[0].get("observedAt") if records else None),
            finished_at=self._clock().isoformat(), working_dir=self.working_dir,
            archive_dir=self.archive_dir,
            control_plane=self._recorded_control_plane(records),
            members=rows,
            reservations={"peakWorkers": peak, "peakControllers": peak_controllers,
                          "workerSlotsUsed": book.worker_slots_used(),
                          "controllerSlotsUsed": book.controller_slots_used(),
                          "active": sorted(book.active())},
            usage=usage_module.summary(usage_by_member),
            evaluator=self._captured_evaluator(),
            board={"enabled": bool(self.plan["board"]["enabled"]),
                   "export": next((row.get("board") for row in self._captures.values()
                                   if row.get("board")), None)},
            gaps=gaps,
            selection={"direction": self.plan["selection"]["direction"],
                       "tieBreak": list(self.plan["selection"]["tieBreak"])},
            termination=self._termination(journal),
            # The summary is captured *into* the archive, so it cannot contain the archive's own
            # verdict without a second write that would change the captured bytes. The verdict is
            # the journal's `archived` record and the delivery index entry.
            archive={"state": "pending",
                     "note": "archive verdict is in the trial journal and the archive index"})

    def _termination(self, journal):
        """How each slot ended, and the trial's rollup, taken from the controllers' own logs.

        `completed` means every planned member reported `worker_done` before its allowance;
        `cutoff` means a member deadline/watchdog ended the Run; a whole-trial stop keeps its own
        reason. A multi-Run trial can differ per slot, so the rollup says `mixed` instead of
        picking one Run's answer for all of them.
        """
        started = self._started_slots(journal)
        slots = {}
        for slot in self._slots(journal):
            if started.get(slot["slotId"]) in (None, "skipped"):
                continue
            observation = self.supervisor.observe(slot["slotId"]) or {}
            slots[slot["slotId"]] = observation.get("termination") or "unknown"
        values = list(slots.values())
        if not values or all(value == "unknown" for value in values):
            reason = "unknown"
        elif all(value == "completed" for value in values):
            reason = "completed"
        elif all(value == "cutoff" for value in values):
            reason = "cutoff"
        elif len(set(values)) == 1:
            reason = values[0]
        else:
            reason = "mixed"
        return {"reason": reason, "slots": slots}

    def _journal_gaps(self, records):
        gaps = []
        for record in records:
            code = GAP_EVENTS.get(record.get("event"))
            if code:
                details = record.get("details") or {}
                gaps.append({"code": code, "observedAt": record.get("observedAt"),
                             "slotId": details.get("slotId"),
                             "detail": details.get("code") or details.get("reason")})
        return gaps

    def _native_control_plane(self):
        """Whether the frozen argv named this host's own CLI instead of a URL and bearer file."""
        return self.control_plane_url == NATIVE_CONTROL_PLANE and self.bearer_file is None

    def _recorded_control_plane(self, records):
        """What the summary says about the transport: a name for native, URL plus fingerprint else.

        The sentinel is not an address, so writing it as `url` would describe a control plane a
        reader cannot reach; the journal already carries `{"transport": "orca-cli"}`.
        """
        if self._native_control_plane():
            return {"transport": "orca-cli"}
        return {"url": self.control_plane_url,
                "bearerSha256": self._control_fingerprint(records)}

    def _control_fingerprint(self, records):
        for record in records:
            control = (record.get("details") or {}).get("controlPlane") or {}
            bearer = control.get("bearer") or {}
            if bearer.get("sha256"):
                return bearer["sha256"]
        return None

    def _member(self, member_id):
        for member in self.plan["members"]:
            if member["memberId"] == member_id:
                return member
        refuse("peer_plan_invalid", field="members", reason="unknown_member",
               memberId=member_id)

    def _write_summary(self, state):
        archive = self._last_archive
        if state == "archived" and archive.get("state") == "not_run":
            for record in reversed(self.journal.records()):
                if record.get("event") == "archived":
                    archive = record.get("details") or archive
                    break
        return {"launchId": self.launch_id, "state": state,
                "trialId": self.plan["trialId"], "planSha256": self.plan_sha256,
                "gaps": list(self.gaps), "archive": archive}
