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
import subprocess
import sys
import threading
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

from coordinator_io import canonical, digest, publish_new, replace_json, write_new

from . import candidate
from . import capture as capture_module
from .board_client import as_board_client, board_client_for
from . import controller as controller_module
from . import overview as overview_module
from . import plan as plan_module
from . import provision as provision_module
from . import summary as summary_module
from . import teardown as teardown_module
from . import usage as usage_module
from .errors import Refusal, refuse
from .journal import (RESERVATION_REQUESTED, AppendLog, ReservationBook, open_journal,
                      peak_workers)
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
    "integrator_drain_incomplete": "integrator_drain_incomplete",
    "integrator_tick_failed": "integrator_tick_failed",
}

DEFAULT_POLL_SECONDS = 5.0
# silence_guard probe bounds (peer-long-horizon §4.4, M4b): one board page-set and one
# `git log` per candidate member, both behind `call_bounded`. A probe that cannot finish
# is "unverifiable", never "silent" — the guard only fires on positive evidence.
_SILENCE_PROBE_PAGES = 4
_SILENCE_PROBE_LIMIT = 200
_SILENCE_PROBE_TIMEOUT = 10.0
BUDGET_WARN_THRESHOLDS = (70, 90)
BUDGET_STATUS_FILE = "budget-status.json"
# The sentinel `--native-control-plane` resolves to: the Runner talks to this execution host's own
# version-matched `orca` CLI, so there is no control-plane URL or bearer file to record. It is a
# private sentinel, not an address, and the journal/summary keep the transport name instead.
NATIVE_CONTROL_PLANE = "orca://local"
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
                 diff_stat=None, on_tick=None, on_slot_event=None,
                 integrator_slack=None, forgejo_bearer_file=None):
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
        # Deterministic lifecycle extension points. Both default to None and do nothing, so the
        # schedule loop is unchanged unless a caller (a later integrator or governance hook) opts in.
        # `on_tick(journal)` is called once per poll iteration; `on_slot_event(slot, observation)`
        # once per observed started slot, after `supervisor.observe` and before any teardown.
        self.on_tick = on_tick
        self.on_slot_event = on_slot_event
        # Integrator hosting (plan v2 `integration.enabled`, #609 / M1b): at most one tick
        # thread in flight, its outcome collected by the schedule loop; `_integrator_halt`
        # stops new ticks once `stopping` begins so the drain owns the queue from there.
        self._integrator_thread = None
        self._integrator_outcome = None
        self._integrator_halt = threading.Event()
        self._integrator_run_ids = set()
        self._integrator_failure_reported = False
        # M3-ext (#612): the Forgejo write token's file path from the pinned scheduler
        # policy; forwarded to the Integrator verbatim, never read into the environment.
        self._forgejo_bearer_file = forgejo_bearer_file
        # Seconds added to `verifyTimeoutMs` when bounding one tick's join; tests shrink it.
        self._integrator_slack = 30.0 if integrator_slack is None else integrator_slack
        self._silence_probe_gaps = set()
        self._budget_status_key = None
        self._budget_gap_reported = False
        self._budget_stop_gap_reported = False
        # The Board read seam (multi-host C0): built in `run()` once the plan is known, so a
        # `board.backend: "remote_http"` plan is refused before the journal or any local
        # effect exists — it must never silently read the local SQLite Board instead.
        self._board_client = None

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
        self._board_client = board_client_for(self.plan, self.native)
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
        teardown_module.quiesce(self, journal)
        if journal.state() == "quiescent":
            teardown_module.capture(self, journal)
        if journal.state() == "captured":
            teardown_module.release(self, journal)
        if journal.state() == "released":
            teardown_module.archive(self, journal)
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

    # -- rolling generations (plan v2 `lifecycle.mode == "rolling_generation") -----------------

    def _rolling(self):
        return (self.plan.get("lifecycle") or {}).get("mode") == "rolling_generation"

    def _generation_progress(self, journal):
        """Which `(memberId, generation)` rotations the journal already proves happened.

        Four independent markers, so a restart re-derives the same position: `generation_captured`
        (evidence bundle written), `generation_respawn_intent` (the controller may rotate),
        `generation_frozen` (a freeze decision was recorded) and `generation_freeze_intent`
        (the intent actually reached the controller's inbox).
        """
        captured, intents, frozen, freeze_sent = set(), set(), {}, set()
        for record in journal.records():
            details = record.get("details") or {}
            key = (details.get("memberId"), details.get("generation"))
            event = record.get("event")
            if event == "generation_captured":
                captured.add(key)
            elif event == "generation_respawn_intent":
                intents.add(key)
            elif event == "generation_frozen":
                frozen[key] = details.get("reason") or "generation_frozen"
            elif event == "generation_freeze_intent":
                freeze_sent.add(key)
        return captured, intents, frozen, freeze_sent

    def _service_generations(self, journal, slot, observation):
        """Advance every member waiting on this generation's capture → reset → respawn.

        Runs inside the schedule loop for started, non-terminal slots. Each step is journaled
        before the next effect, so a scheduler restart folds the same position: capture is
        skipped once `generation_captured` exists, the reset is idempotent and re-run until the
        respawn intent is sent, and a freeze decision re-sends only its intent.
        """
        awaiting = (observation or {}).get("awaitingCapture") or {}
        if not awaiting:
            return
        captured, intents, frozen, freeze_sent = self._generation_progress(journal)
        members = {member["memberId"]: member
                   for member in self._assignment(slot)["members"]}
        run_id = (observation or {}).get("runId") or ""
        for member_id in sorted(awaiting):
            info = awaiting[member_id]
            if not isinstance(info, dict):
                continue
            generation = info.get("generation")
            member = members.get(member_id)
            if generation is None or member is None:
                continue
            key = (member_id, generation)
            if key in frozen:
                if key not in freeze_sent:
                    reason = frozen[key]
                    self.supervisor.request_freeze(
                        slot["slotId"], member_id=member_id, generation=generation,
                        reason=reason)
                    journal.append(state="running", event="generation_freeze_intent",
                                   details={"slotId": slot["slotId"], "memberId": member_id,
                                            "generation": generation, "reason": reason})
                continue
            if key in intents:
                continue
            if key not in captured and not self._capture_generation(
                    journal, slot, member, info, generation, run_id):
                continue  # the capture failure froze this member inside the helper
            # The budget guard runs on the freshest capture, *before* the reset and the
            # respawn intent: a 70/90 warning must already be in `budget-status.json` for the
            # snapshot the next generation compiles, and a 100% stop must land before this
            # member is offered another generation.
            if self._service_budget_guard(journal):
                continue
            # The reset target is the integration branch's remote head — `origin/<mainBranch>`
            # when integration is enabled, `origin/main` otherwise — resolved here because the
            # plan, not the capture helper, owns that policy.
            integration = self.plan.get("integration") or {}
            branch = (integration.get("mainBranch")
                      if integration.get("enabled") else None) or "main"
            reset, gap = capture_module.call_bounded(
                lambda member=member: capture_module.reset_worktree(
                    member["worktree"], target="origin/%s" % branch),
                self.capture_timeout)
            if gap is not None or reset is None or not reset.get("ok"):
                detail = gap or {"code": "worktree_reset_failed",
                                 "step": (reset or {}).get("step")}
                self._freeze_generation(journal, slot, member_id, generation,
                                        "worktree_reset_failed", detail)
                continue
            journal.append(state="running", event="generation_reset",
                           details={"slotId": slot["slotId"], "memberId": member_id,
                                    "generation": generation, "head": reset.get("head")})
            self.supervisor.request_respawn(slot["slotId"], member_id=member_id,
                                            generation=generation)
            journal.append(state="running", event="generation_respawn_intent",
                           details={"slotId": slot["slotId"], "memberId": member_id,
                                    "generation": generation})

    def _capture_generation(self, journal, slot, member, info, generation, run_id):
        """Persist one ended generation's usage + git evidence; False means it froze."""
        member_id = member["memberId"]
        directory = (self.state_dir / "generations" / slot["slotId"]
                     / member_id / ("gen-%d" % generation))
        usage_dir = directory / "usage"
        usage_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        dispatch_id = info.get("dispatchId") or ""
        usage = usage_module.capture_pre_release(
            run_id=run_id, dispatch_id=dispatch_id,
            output_path=usage_dir / ("%s.receipt.json" % member_id),
            config=self.usage_config, timeout=self.capture_timeout)
        evidence, gap = capture_module.call_bounded(
            lambda member=member: capture_module.git_evidence(member["worktree"]),
            self.capture_timeout)
        if gap is not None or evidence is None:
            # code_capture_failed / dirty-tree-unproven: freeze this member's slot — no
            # clean, no rotate — and let healthy peers in the same Run keep going.
            self._freeze_generation(journal, slot, member_id, generation,
                                    "code_capture_failed",
                                    gap or {"code": "no_git_evidence"})
            return False
        files = {"usage.json": capture_module.json_bytes(usage),
                 "git/diff.patch": evidence["diff"],
                 "git/head.txt": evidence["head"] + "\n",
                 "git/status.txt": evidence["status"],
                 "git/untracked.json": capture_module.json_bytes(evidence["untracked"])}
        receipt = usage_dir / ("%s.receipt.json" % member_id)
        if receipt.is_file() and not receipt.is_symlink():
            files["usage/%s.receipt.json" % member_id] = receipt.read_bytes()
        manifest = capture_module.write_bundle(directory, files)
        journal.append(state="running", event="generation_captured",
                       details={"slotId": slot["slotId"], "memberId": member_id,
                                "generation": generation, "directory": str(directory),
                                "manifestSha256": digest(capture_module.json_bytes(manifest)),
                                "dispatchId": dispatch_id})
        return True

    def _freeze_generation(self, journal, slot, member_id, generation, reason, detail=None):
        details = {"slotId": slot["slotId"], "memberId": member_id,
                   "generation": generation, "reason": reason}
        if detail is not None:
            details["detail"] = detail
        journal.append(state="running", event="generation_frozen", details=details)
        self.gaps.append({"code": "generation_frozen", "slotId": slot["slotId"],
                          "memberId": member_id, "generation": generation,
                          "reason": reason})
        self.supervisor.request_freeze(slot["slotId"], member_id=member_id,
                                       generation=generation, reason=reason)
        journal.append(state="running", event="generation_freeze_intent",
                       details=details)

    # -- built-in governance (peer-long-horizon §4.4, M4b) ---------------------------------
    #
    # `silence_guard` and `budget_guard` are deterministic scheduler duties, not plugins: both
    # read only journaled/provable state, both degrade to a recorded gap on unverifiable input,
    # and both act through the same intents/marker the rest of the trial already honours.

    @staticmethod
    def _instant(value):
        if not isinstance(value, str):
            return None
        text = value.strip()
        if text.endswith("Z"):
            text = text[:-1] + "+00:00"
        try:
            parsed = datetime.fromisoformat(text)
        except ValueError:
            return None
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=timezone.utc)
        return parsed

    def _silence_rotated(self, journal):
        """(slotId, memberId, generation) triples this journal already rotated for silence."""
        rotated = set()
        for record in journal.records():
            if record.get("event") != "silence_rotate_intent":
                continue
            details = record.get("details") or {}
            rotated.add((details.get("slotId"), details.get("memberId"),
                         details.get("generation")))
        return rotated

    def _note_silence_gap(self, code, slot_id):
        key = (code, slot_id)
        if key in self._silence_probe_gaps:
            return
        self._silence_probe_gaps.add(key)
        self.gaps.append({"code": code, "slotId": slot_id})

    def _service_silence_guard(self, journal, slot, observation):
        """Rotate one silent member's generation; healthy peers in the Run are untouched.

        A member is silent when its live generation is older than
        `lifecycle.silenceTimeoutMs` and the freshest provable activity — its generation
        start, the worktree's last commit, or its own latest Board post — is older than the
        same bound. Activity is measured, not inferred: a git or Board probe that fails or
        pages out leaves the member unjudged (a gap, never a rotation).
        """
        if not self._rolling():
            return
        timeout = timedelta(milliseconds=self.plan["lifecycle"]["silenceTimeoutMs"])
        now = self._clock()
        members_state = (observation or {}).get("members") or {}
        generations = (observation or {}).get("generations") or {}
        candidates = []
        for member in self._assignment(slot)["members"]:
            member_id = member["memberId"]
            state = members_state.get(member_id) or {}
            if state.get("state") != "started" or not state.get("dispatchId"):
                continue
            started = self._instant(state.get("startedAt"))
            if started is None or now - started <= timeout:
                continue
            candidates.append({"memberId": member_id, "state": state,
                               "generation": generations.get(member_id, 1)})
        if not candidates:
            return
        posts = self._silence_board_posts(journal, slot, observation, candidates)
        if posts is None:
            return  # the Board half of the probe is unverifiable: judge nothing this pass
        rotated = self._silence_rotated(journal)
        for candidate in candidates:
            member_id = candidate["memberId"]
            state = candidate["state"]
            generation = candidate["generation"]
            if (slot["slotId"], member_id, generation) in rotated:
                continue
            last = self._instant(state.get("startedAt"))
            commit_at = self._member_last_commit(member_id)
            if commit_at == "gap":
                self._note_silence_gap("silence_git_probe_failed", slot["slotId"])
                continue
            if commit_at is not None and (last is None or commit_at > last):
                last = commit_at
            post_at = posts.get(state.get("dispatchId"))
            if post_at is not None and (last is None or post_at > last):
                last = post_at
            if last is None or now - last <= timeout:
                continue
            self.supervisor.request_rotate(slot["slotId"], member_id=member_id,
                                           generation=generation,
                                           reason="silence_timeout")
            journal.append(state="running", event="silence_rotate_intent",
                           details={"slotId": slot["slotId"], "memberId": member_id,
                                    "generation": generation, "reason": "silence_timeout",
                                    "lastActivityAt": last.isoformat(),
                                    "silentMs": int((now - last).total_seconds() * 1000)})

    def _member_last_commit(self, member_id):
        """Latest commit instant in the member's worktree, `"gap"` when unprovable."""
        worktree = (self.bindings.get(member_id) or {}).get("path")
        if not worktree:
            return "gap"

        def probe():
            completed = subprocess.run(
                ["git", "-C", str(worktree), "log", "-1", "--format=%cI"],
                stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL, timeout=_SILENCE_PROBE_TIMEOUT, check=False)
            if completed.returncode != 0:
                return "error"
            return completed.stdout.decode("utf-8", "replace").strip()

        value, gap = capture_module.call_bounded(probe, _SILENCE_PROBE_TIMEOUT + 1.0)
        if gap is not None or value in (None, "error"):
            return "gap"
        parsed = self._instant(value)
        if parsed is None:
            # git answered but its timestamp cannot be read: that is not "no activity",
            # it is an unverifiable probe — a gap, never evidence of silence.
            return "gap"
        return parsed

    def _silence_board_posts(self, journal, slot, observation, candidates):
        """{dispatchId: latest post instant} for the candidates, or None when unprovable.

        Metadata pages carry `authorDispatchId`/`createdAt`, so no per-post detail read is
        needed. Pagination is bounded; running out of pages or hitting a read error returns
        None — an incomplete Board view cannot prove "no new post".
        """
        # The capability check stays on the native seam: a `native` without
        # `board_inspect` cannot serve any BoardClient backend, so the probe is
        # unverifiable and the guard judges nothing — never a silent rotation.
        run_id = (observation or {}).get("runId")
        if getattr(self.native, "board_inspect", None) is None or not run_id:
            self._note_silence_gap("silence_board_probe_unavailable", slot["slotId"])
            return None
        wanted = {candidate["state"].get("dispatchId")
                  for candidate in candidates} - {None}
        if not wanted:
            return {}
        board = self._board()

        def probe():
            latest = {}
            cursor = None
            for _page in range(_SILENCE_PROBE_PAGES):
                page = board.list(run_id, cursor=cursor, limit=_SILENCE_PROBE_LIMIT)
                if not isinstance(page, dict):
                    return latest, False
                posts = page.get("posts")
                if not isinstance(posts, list):
                    return latest, False
                has_more = page.get("hasMore")
                if not isinstance(has_more, bool):
                    return latest, False
                for row in posts:
                    if not isinstance(row, dict):
                        return latest, False
                    author = row.get("authorDispatchId")
                    if author is None:
                        # An unattributable post could belong to a candidate: the Board
                        # cannot prove "no new post", so nothing is judged this pass.
                        return latest, False
                    if author not in wanted:
                        continue
                    at = self._instant(row.get("createdAt"))
                    if at is None:
                        return latest, False
                    if author not in latest or at > latest[author]:
                        latest[author] = at
                if not has_more:
                    return latest, True
                cursor = page.get("nextSince")
                if cursor is None:
                    return latest, False
            return latest, False

        value, gap = capture_module.call_bounded(probe, _SILENCE_PROBE_TIMEOUT + 1.0)
        if gap is not None or not isinstance(value, tuple) or not value[1]:
            self._note_silence_gap("silence_board_probe_failed", slot["slotId"])
            return None
        return value[0]

    # -- budget_guard (peer-long-horizon §4.4, M4b) ----------------------------------------

    def _usage_aggregate(self):
        """Known-token sum over captured generation bundles; unknown stays out, never 0.

        A generation's `usage.json` contributes its `tokens` only when coverage is `exact`
        or `partial` AND the counter is a validated non-negative integer — the M4a
        `accumulate` rule. `unknown` coverage, a missing/invalid counter, an unreadable
        file and a non-object row all land in `gaps`: a measured zero (`exact`,
        `tokens: 0`) stays a measured row and is never confused with an unmeasured one.
        The headline coverage mirrors `_integrator_usage_snapshot`: `exact` only when
        every captured row is exact, `partial` when anything measured sits beside a gap,
        `unknown` when nothing was measured at all.
        """
        tokens = 0
        captured = 0
        exact = 0
        partial = 0
        gaps = []
        for path in sorted(self.state_dir.glob("generations/*/*/gen-*/usage.json")):
            label = "/".join(path.parts[-4:-1])
            captured += 1
            try:
                record = json.loads(path.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                gaps.append(label)
                continue
            if not isinstance(record, dict):
                gaps.append(label)
                continue
            coverage = usage_module.coverage_or_unknown(record.get("coverage"))
            value = record.get("tokens")
            valid = isinstance(value, int) and not isinstance(value, bool) and value >= 0
            if coverage == "unknown" or not valid:
                gaps.append(label)
                continue
            tokens += value
            if coverage == "exact":
                exact += 1
            else:
                partial += 1
        if captured == 0 or (exact == 0 and partial == 0):
            coverage = "unknown"
        elif partial == 0 and captured == exact:
            coverage = "exact"
        else:
            coverage = "partial"
        # `tokens` is null — never 0 — when no generation was measured: an unmeasured
        # total is unknown, and 0 would read as a real zero-spend measurement.
        return {"tokens": tokens if exact + partial else None,
                "captured": captured, "gaps": gaps, "coverage": coverage}

    def _budget_fired(self, journal):
        """Thresholds already journaled and whether the stop marker was already requested."""
        fired = set()
        stopped = False
        for record in journal.records():
            event = record.get("event")
            if event == "budget_guard_warning":
                fired.add((record.get("details") or {}).get("threshold"))
            elif event == "budget_guard_stop":
                stopped = True
        return fired, stopped

    def _budget_stop(self, journal, used, max_tokens, coverage):
        """Write `stop.v1.json` at the cap; True only when the stop is proven.

        A marker that already stands — ours from before a restart, or an operator's or
        deadline's — is never overwritten and latches `budget_guard_stop` with
        `competingMarker`. A failed write latches nothing: the gap is recorded once and
        the next pass retries, so a transient I/O error cannot permanently disarm the
        cutoff while the journal claims the stop happened.
        """
        if self._stop_marker() is not None:
            journal.append(state="running", event="budget_guard_stop",
                           details={"usedTokens": used, "maxTokens": max_tokens,
                                    "coverage": coverage, "stopMarkerWritten": False,
                                    "competingMarker": True})
            return True
        marker = self.state_dir / "stop.v1.json"
        try:
            publish_new(marker, {"schemaVersion": 1, "reason": "budget_exhausted",
                                 "source": "budget_guard", "usedTokens": used,
                                 "maxTokens": max_tokens, "coverage": coverage,
                                 "observedAt": self._clock().isoformat()})
        except OSError as error:
            if not self._budget_stop_gap_reported:
                self._budget_stop_gap_reported = True
                detail = str(error)[:200]
                self.gaps.append({"code": "budget_stop_write_failed",
                                  "detail": detail})
                journal.append(state="running", event="budget_stop_write_failed",
                               details={"detail": detail})
            return False
        journal.append(state="running", event="budget_guard_stop",
                       details={"usedTokens": used, "maxTokens": max_tokens,
                                "coverage": coverage, "stopMarkerWritten": True})
        return True

    def _service_budget_guard(self, journal):
        """70/90 warnings into the cold-start snapshot; 100% writes `stop.v1.json`.

        Returns True whenever the cap is exhausted — the caller uses that to skip a respawn
        offer for a generation the budget already ended, on this pass and every later one.
        An operator's or deadline's existing marker is never overwritten, and a trial with
        no `budget.maxTokens` (every schemaVersion-1 plan) returns immediately. The stop
        latches (`budget_guard_stop`) only once a marker is proven on disk; until then the
        write is retried each pass and the failure stays a named gap. When no generation
        was measured `usedTokens` is null and no threshold or stop can fire — unknown is
        not zero and not exhaustion.
        """
        budget = self.plan.get("budget") or {}
        max_tokens = budget.get("maxTokens")
        if isinstance(max_tokens, bool) or not isinstance(max_tokens, int) \
                or max_tokens <= 0:
            return False
        aggregate = self._usage_aggregate()
        used = aggregate["tokens"]  # None when no generation was measured
        captured = aggregate["captured"]
        gaps = aggregate["gaps"]
        coverage = aggregate["coverage"]
        fired, stopped = self._budget_fired(journal)
        # An unmeasured total can fire no threshold and no stop: unknown is not 100%.
        exhausted = used is not None and used >= max_tokens
        if exhausted and not stopped:
            stopped = self._budget_stop(journal, used, max_tokens, coverage)
        warnings = ([] if used is None else
                    sorted(t for t in BUDGET_WARN_THRESHOLDS
                           if used * 100 >= t * max_tokens and t not in fired))
        all_warnings = sorted(fired | set(warnings))
        status = {"schemaVersion": 1, "kind": "peer_budget_status",
                  "maxTokens": max_tokens, "usedTokens": used, "coverage": coverage,
                  "generationsCaptured": captured, "generationsUnknown": len(gaps),
                  "unknownGenerations": gaps[:16],
                  "warnings": [{"threshold": t, "usedTokens": used,
                                "maxTokens": max_tokens} for t in all_warnings],
                  "stopped": stopped,
                  "observedAt": self._clock().isoformat()}
        key = canonical(status)
        if key != self._budget_status_key:
            self._budget_status_key = key
            replace_json(self.state_dir / BUDGET_STATUS_FILE, status)
        for threshold in warnings:
            journal.append(state="running", event="budget_guard_warning",
                           details={"threshold": threshold, "usedTokens": used,
                                    "maxTokens": max_tokens, "coverage": coverage})
        if gaps and not self._budget_gap_reported:
            self._budget_gap_reported = True
            self.gaps.append({"code": "budget_usage_unknown",
                              "generationsUnknown": len(gaps)})
            journal.append(state="running", event="budget_usage_unknown",
                           details={"generationsUnknown": len(gaps),
                                    "generationsCaptured": captured})
        return exhausted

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
            if self.on_tick is not None:
                self.on_tick(journal)
            started = self._started_slots(journal)
            torn = self._torn_down(journal)
            for slot in self._slots(journal):
                marker = started.get(slot["slotId"])
                if marker in (None, "skipped") or slot["slotId"] in torn:
                    continue
                observation = self.supervisor.observe(slot["slotId"])
                if self.on_slot_event is not None:
                    self.on_slot_event(slot, observation)
                # The controller creates its Run; the store may only accept that Run's members
                # once this binding exists, so it is recorded as soon as the Run is observable.
                self._bind_evaluator_run(journal, slot, observation)
                run_id = (observation or {}).get("runId")
                if run_id:
                    self._integrator_run_ids.add(run_id)
                if self._rolling():
                    self._service_generations(journal, slot, observation)
                    self._service_silence_guard(journal, slot, observation)
                if observation.get("phase") in TERMINAL_PHASES:
                    teardown_module.teardown_slot(self, journal, slot, observation)
            self._service_budget_guard(journal)
            self._service_integrator(journal)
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
        if self._rolling():
            # Rolling generations are bounded by the trial deadline itself plus grace: the
            # per-generation duration is the controller's rotation clock, not a reason to
            # fence a healthy slot early.
            return self._deadline() + self._grace_window()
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
            teardown_module.release_reservation(self, journal, slot["slotId"],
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

    # -- observation projections (D7 / M5, design §3.5C) ----------------------------------

    def _write_observation(self, journal):
        """Publish all projections. A projection failure is a gap, never a trial failure."""
        self._write_members(journal)
        self._write_generations(journal)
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

    def _write_generations(self, journal):
        """`generations.v1.json` — the per-generation history `members.v1.json` cannot hold."""
        try:
            document = overview_module.generation_rows(
                plan=self.plan, plan_sha256=self.plan_sha256,
                slots=self._slots(journal), slot_logs=self._slot_logs(journal),
                state_dir=self.state_dir, captures=self._captures,
                observed_at=self._clock().isoformat())
            overview_module.write(self.state_dir, overview_module.GENERATIONS_FILE,
                                  document)
        except (OSError, ValueError) as error:
            self._note_observation_gap("generations_projection_failed", error)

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

    # -- integrator hosting (plan v2 `integration.enabled`, issue #609 / M1b) --------------
    #
    # `integrator.py` (#608) is hosted here, never inside a controller: ticks run on one
    # managed daemon thread so a slow `verifyCommand` cannot stall the schedule loop, and at
    # most one tick is ever in flight. Every outcome is journaled as `integrator_tick`; the
    # `stopping`-phase drain (`_drain_integration`, called from `teardown.quiesce`) joins the
    # in-flight tick to completion and then drains the queue itself — a tick is never
    # abandoned mid-verify, so nothing can push to `main` after quiescence is claimed.

    _INTEGRATOR_DRAIN_TICKS = 4

    def _board(self):
        """The plan-selected BoardClient; wraps the current `native` before `run()`.

        The fallback is deliberately not cached: `native` is a seam tests (and a restarted
        probe) may rebind, and a stale wrapper would keep serving the old backend.
        """
        if self._board_client is not None:
            return self._board_client
        return as_board_client(self.native)

    def _integration_enabled(self):
        integration = self.plan.get("integration") or {}
        if integration.get("enabled") is not True:
            return False
        # `mode: "external"` hands merging to the center Merge Train (multi-host §4): the
        # node must not also run the local `integrator.py` against the same remote.
        return integration.get("mode") != "external"

    def _forgejo_integration(self):
        integration = self.plan.get("integration") or {}
        return integration.get("forgejo") if integration.get("enabled") is True else None

    @staticmethod
    def _integrator_module():
        try:
            from . import integrator as module
            return module
        except ImportError:
            return None

    def _integration_run_ids(self, journal):
        """Runs whose Boards may carry `patch_summary` posts: observed this process plus
        every Run id the slot logs prove (a restart re-derives them, never trusts memory)."""
        ids = set(self._integrator_run_ids)
        for records in self._slot_logs(journal).values():
            try:
                facts = controller_module.fold(records)
            except Exception:
                continue
            if facts.get("runId"):
                ids.add(facts["runId"])
        return sorted(ids)

    def _service_integrator(self, journal):
        """Keep at most one integrator tick in flight; journal each finished outcome."""
        if not self._integration_enabled() or self._integrator_halt.is_set():
            return
        thread = self._integrator_thread
        if thread is not None:
            if thread.is_alive():
                return
            self._record_integrator_outcome(journal, self._take_integrator_outcome())
        run_ids = self._integration_run_ids(journal)
        if not run_ids and self._forgejo_integration() is None:
            # No Run was ever proven and no Forgejo PR channel exists, so no candidate
            # could ever have been posted; Forgejo mode discovers without run ids.
            return
        self._integrator_outcome = None
        self._integrator_thread = threading.Thread(
            target=self._integrator_worker, args=(run_ids,), daemon=True)
        self._integrator_thread.start()

    def _integrator_worker(self, run_ids):
        outcome = {"gaps": []}
        try:
            module = self._integrator_module()
            if module is None:
                outcome["error"] = "integrator_module_unavailable"
            else:
                integrator = module.Integrator(
                    self.state_dir, self.plan, self.native, run_ids,
                    usage_snapshot=self._integrator_usage_snapshot,
                    forgejo_bearer_file=self._forgejo_bearer_file)
                result = integrator.tick()
                for key in ("reconciled", "enqueued", "merged", "conflicts", "failed"):
                    outcome[key] = result.get(key, 0)
                outcome["gaps"] = list(result.get("gaps") or [])
        except Exception as error:  # noqa: BLE001 - a tick failure is evidence, not a crash
            outcome["error"] = getattr(error, "code", None) or type(error).__name__
            outcome["gaps"].append({"code": "integrator_tick_failed",
                                    "detail": str(error)[:300]})
        self._integrator_outcome = outcome

    def _take_integrator_outcome(self):
        outcome = self._integrator_outcome
        self._integrator_outcome = None
        return outcome

    def _record_integrator_outcome(self, journal, outcome):
        if not outcome:
            return
        details = {key: outcome[key] for key in
                   ("reconciled", "enqueued", "merged", "conflicts", "failed")
                   if key in outcome}
        details["gaps"] = outcome.get("gaps") or []
        if outcome.get("error"):
            details["error"] = outcome["error"]
        journal.append(state=journal.state(), event="integrator_tick", details=details)
        if outcome.get("error") and not self._integrator_failure_reported:
            # Recurring tick failures would otherwise flood the gap fold with one row per
            # poll; the first is journaled as a trial gap, later ones stay in tick details.
            self._integrator_failure_reported = True
            journal.append(state=journal.state(), event="integrator_tick_failed",
                           details={"error": outcome["error"]})

    def _integrator_usage_snapshot(self):
        """Cumulative pre-release usage for `merge_ok` records: measured sums only."""
        tokens, captured, with_tokens = 0, 0, 0
        coverages = []
        for path in sorted(self.state_dir.glob("generations/*/*/gen-*/usage.json")):
            try:
                record = json.loads(path.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                continue
            if not isinstance(record, dict):
                continue
            captured += 1
            coverages.append(usage_module.coverage_or_unknown(record.get("coverage")))
            value = record.get("tokens")
            if isinstance(value, int) and not isinstance(value, bool):
                tokens += value
                with_tokens += 1
        if not captured:
            coverage = "unknown"
        elif all(item == "exact" for item in coverages):
            coverage = "exact"
        elif any(item in ("exact", "partial") for item in coverages):
            coverage = "partial"
        else:
            coverage = "unknown"
        return {"final": False, "coverage": coverage,
                "tokens": tokens if with_tokens else None,
                "generationsCaptured": captured,
                "generationsWithTokens": with_tokens,
                "note": "pre-release per-generation sums; unmeasured is a gap, never 0"}

    def _integrator_bound(self):
        """Worst-case seconds one tick may run: every queued candidate verified serially,
        each bounded by the plan's `verifyTimeoutMs`, plus slack for git/fetch overhead."""
        integration = self.plan.get("integration") or {}
        timeout_ms = integration.get("verifyTimeoutMs") or 0
        depth = integration.get("maxQueueDepth") or 1
        return (float(timeout_ms) * max(int(depth), 1)) / 1000.0 + self._integrator_slack

    def _drain_tick(self, journal, run_ids, bound):
        """One integrator tick on a joined thread; `(completed, outcome)` — never abandoned."""
        self._integrator_outcome = None
        thread = threading.Thread(target=self._integrator_worker, args=(run_ids,),
                                  daemon=True)
        self._integrator_thread = thread
        thread.start()
        thread.join(bound)
        if thread.is_alive():
            return False, None
        outcome = self._take_integrator_outcome()
        self._record_integrator_outcome(journal, outcome)
        return True, outcome

    def _integration_pending(self):
        module = self._integrator_module()
        name = getattr(module, "STATUS_FILE", "integration-status.json") \
            if module is not None else "integration-status.json"
        try:
            status = json.loads((self.state_dir / name).read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return None
        value = status.get("pendingCount")
        return value if isinstance(value, int) and not isinstance(value, bool) else None

    def _integration_gap(self, journal, reason, **extra):
        details = {"reason": reason}
        details.update(extra)
        journal.append(state="stopping", event="integrator_drain_incomplete",
                       details=details)

    def _drain_integration(self, journal):
        """Ordered drain for `integration.enabled`, called from `teardown.quiesce`.

        Returns False when the drain cannot be *proven*: a still-live tick thread past its
        bound, or a queue that stays pending / keeps reporting discovery gaps after the
        bounded ticks. False keeps the trial in `stopping` — `quiescent`, capture and archive
        are never claimed while merge evidence may still be moving.
        """
        if not self._integration_enabled():
            return True
        self._integrator_halt.set()
        bound = self._integrator_bound()
        # The in-flight tick is joined to completion and its outcome journaled as evidence,
        # but it started before the halt and is not itself a drain tick: the drain decision
        # rests only on ticks `_drain_tick` runs to completion inside this bound.
        thread = self._integrator_thread
        if thread is not None:
            if thread.is_alive():
                thread.join(bound)
                if thread.is_alive():
                    self._integration_gap(journal, "tick_unfinished")
                    return False
            outcome = self._take_integrator_outcome()
            if outcome is not None:
                self._record_integrator_outcome(journal, outcome)
        run_ids = self._integration_run_ids(journal)
        if not run_ids and self._forgejo_integration() is None:
            # No Run was ever proven and no Forgejo PR channel exists, so no Worker
            # could have posted a patch_summary; Forgejo mode drains without run ids.
            journal.append(state="stopping", event="integrator_drained",
                           details={"reason": "no_run_ids"})
            return True
        ticks = 0
        while ticks < self._INTEGRATOR_DRAIN_TICKS:
            completed, outcome = self._drain_tick(journal, run_ids, bound)
            if not completed:
                self._integration_gap(journal, "tick_unfinished", phase="drain")
                return False
            ticks += 1
            outcome = outcome or {}
            # A tick that raised leaves `integration-status.json` stale — `pendingCount`
            # alone can read 0 from a previous pass, so the outcome itself must be clean:
            # no exception and no discovery gap on this tick.
            if (self._integration_pending() == 0 and not outcome.get("error")
                    and not (outcome.get("gaps") or [])):
                journal.append(state="stopping", event="integrator_drained",
                               details={"ticks": ticks})
                return True
        self._integration_gap(journal, "drain_incomplete", ticks=ticks,
                              pendingCount=self._integration_pending())
        return False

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
            generations=self._generations_summary(journal),
            # The summary is captured *into* the archive, so it cannot contain the archive's own
            # verdict without a second write that would change the captured bytes. The verdict is
            # the journal's `archived` record and the delivery index entry.
            archive={"state": "pending",
                     "note": "archive verdict is in the trial journal and the archive index"})

    def _generations_summary(self, journal):
        """The `generations` block: aggregate of the same rows `generations.v1.json` publishes."""
        try:
            document = overview_module.generation_rows(
                plan=self.plan, plan_sha256=self.plan_sha256,
                slots=self._slots(journal), slot_logs=self._slot_logs(journal),
                state_dir=self.state_dir, captures=self._captures,
                observed_at=self._clock().isoformat())
        except (OSError, ValueError, KeyError):
            return None
        return summary_module.generations_summary(
            document.get("generations"),
            merge_outcomes=document.get("mergeOutcomes"))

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
