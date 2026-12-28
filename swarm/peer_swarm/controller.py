"""One deterministic controller per Run: the only party that holds a Run's owner identity.

The scheduler cannot create a Run, dispatch a Worker, stop or release one — M0 §3 froze those
actions to the pinned coordinator's **live** proof, and a separate scheduler process has no such
proof. So each Run gets one controller terminal (`terminal create --controller`) running this
program. It performs exactly the lifecycle calls in M0 §3 and nothing else: no model call, no
research decision, no candidate selection, no posting to the Board.

It is also the half that keeps working when the scheduler dies: the per-member cutoff and the
`stop.v1.json` marker are read from the trial state directory, and a controller that reaches its
deadline stops its own Workers. It does **not** invent a release or an archive on its own — release
must follow the scheduler's capture (usage before release, §7.2), so a controller whose scheduler is
gone records `awaiting_release` and exits after a bounded wait, leaving the audited operator path
(N3) as the only recovery. That limitation is stated in the Runner document, not hidden here.

Assignment: the scheduler writes `<stateDir>/slots/<slotId>.json` before it creates the terminal,
because the frozen controller CLI takes a **program path**, not arguments. The wrapper script the
scheduler writes embeds this slot id.

The controller also consumes its Run's FIFO lifecycle inbox (`check` + `ack`, M0 §3). A settled
`worker_done` is evidence a member is terminal, so when every planned member has reported one the
Run is finished before the per-member allowance: the same stop → quiescence → usage-before-release
→ retire path runs, but the journal names the reason `completed` instead of `cutoff`. Idle output
is still not completion, and a partial set of reports never ends the Run early.
"""

import json
import subprocess
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

from coordinator_io import directory_lock, LockBusy

from . import board_protocol
from . import plan as plan_module
from . import roles as roles_module
from . import worker as worker_module
from .controller_state import (ASSIGNMENT_SCHEMA_VERSION, INTENTS, LAUNCH_CONFIRMED,
                               LAUNCH_UNPROVEN, SLOT_LOG, ControllerOwnerLost, assignment_digest,
                               fold, launch_receipt, message_payload, slot_assignment)
from .errors import Refusal, refuse
from .journal import AppendLog
from .member_lifecycle import MemberLifecycle, STARTED
from .native import NativeOutcomeUnknown, OWNER_LOSS_CODES

# Lifecycle messages a deterministic controller cannot act on. They are still consumed (the FIFO
# would otherwise block the completions behind them) but recorded as a gap, never as silence.
# `status` and `heartbeat` are routine and only appear in the delivery record.
_UNHANDLED_TYPES = frozenset({"question", "escalation", "decision_gate", "handoff",
                              "dispatch", "merge_ready"})


def _instant_or_none(value):
    """Parse an ISO-8601 instant, tolerating a bare `Z`; `None` when it is not one."""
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


class Controller:
    def __init__(self, assignment_path, *, native, clock=None, sleep=None,
                 max_release_wait=None):
        self.assignment_path = Path(assignment_path)
        self.native = native
        self._clock = clock or (lambda: datetime.now(timezone.utc))
        self._sleep = sleep or time.sleep
        self.max_release_wait = max_release_wait
        self.assignment = None
        self.plan = None
        self.slot_dir = None
        self.log = None
        self.intents = None
        self.lifecycle = None
        self._lock = None

    # -- setup -----------------------------------------------------------------------------

    def load(self):
        raw = self.assignment_path.read_bytes()
        try:
            assignment = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, ValueError):
            refuse("peer_assignment_invalid", path=str(self.assignment_path), reason="not_json")
        if not isinstance(assignment, dict):
            refuse("peer_assignment_invalid", reason="object_required")
        if assignment.get("schemaVersion") != ASSIGNMENT_SCHEMA_VERSION:
            refuse("peer_schema_unsupported", field="assignment",
                   schemaVersion=assignment.get("schemaVersion"),
                   supported=ASSIGNMENT_SCHEMA_VERSION)
        for field in ("slotId", "stateDir", "slotDir", "planFile", "planSha256", "group",
                      "members", "workingDir", "archiveDir"):
            if field not in assignment:
                refuse("peer_assignment_invalid", reason="missing_field", field=field)
        plan_raw = Path(assignment["planFile"]).read_bytes()
        try:
            document = json.loads(plan_raw.decode("utf-8"))
        except (UnicodeDecodeError, ValueError):
            refuse("peer_plan_invalid", field="planFile", reason="not_json")
        plan = plan_module.validate(document, now=self._clock(),
                                    require_future_deadline=False)
        if plan_module.plan_hash(plan) != assignment["planSha256"]:
            refuse("peer_plan_hash_mismatch", reason="plan_file_changed",
                   computed=plan_module.plan_hash(plan), expected=assignment["planSha256"])
        slot_dir = Path(assignment["slotDir"])
        slot_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.assignment = assignment
        self.plan = plan
        self.slot_dir = slot_dir
        self.log = AppendLog(slot_dir / SLOT_LOG, clock=self._clock)
        self.intents = AppendLog(slot_dir / INTENTS, clock=self._clock)
        self.lifecycle = MemberLifecycle(native=self.native, record=self._record,
                                         intents=self.intents)
        return self

    def _records(self):
        return self.log.read()

    def facts(self):
        return fold(self._records())

    def _record(self, event, **details):
        return self.log.append({"event": event, "slotId": self.assignment["slotId"],
                                "details": details})

    # -- lifecycle -------------------------------------------------------------------------

    def run(self):
        """Run one controller to its terminal phase. Never raises for a Worker-side failure."""
        try:
            with directory_lock(self.slot_dir, "controller"):
                return self._run_locked()
        except LockBusy:
            refuse("peer_controller_exists", slotId=self.assignment["slotId"],
                   reason="another_controller_holds_this_slot")

    def _run_locked(self):
        self._record("controller_prepared", slotId=self.assignment["slotId"])
        try:
            grant = self._revalidate_grant()
            run = self._ensure_run(grant)
            if run is None:
                return self._finish("owner_unavailable")
            self._dispatch(grant, run)
            if self._rolling():
                self._watch_rolling(grant, run)
            else:
                self._watch(grant, run)
            return self._finish(self.facts()["phase"])
        except ControllerOwnerLost as refusal:
            self._record("owner_unavailable", code=refusal.code)
            return self._finish("owner_unavailable")
        except Refusal as refusal:
            self._record("controller_failed", code=refusal.code, details=refusal.details)
            return self._finish("failed")

    def _grant_document(self):
        group = [group for group in plan_module.group_members(self.plan)
                 if group["group"] == self.assignment["group"]]
        if len(group) != 1:
            refuse("peer_assignment_invalid", field="group",
                   reason="group_not_in_plan", group=self.assignment["group"])
        return plan_module.read_grant_ref(group[0]["grantRef"])

    def _revalidate_grant(self):
        document = self._grant_document()
        shown = self.native.grant_show(document["grantId"])
        state = shown.get("state") or {}
        grant = shown.get("grant") or {}
        if not state.get("valid"):
            refuse("peer_grant_unavailable", grantId=document["grantId"],
                   revoked=bool(state.get("revoked")), expired=bool(state.get("expired")))
        if grant.get("objectiveText") != document["objectiveText"]:
            refuse("peer_grant_mismatch", field="objectiveText")
        if int(grant.get("maxWorkers") or 0) < len(self.assignment["members"]):
            refuse("peer_grant_mismatch", field="maxWorkers",
                   maxWorkers=grant.get("maxWorkers"),
                   members=len(self.assignment["members"]))
        board = grant.get("boardConfig") or {}
        if board.get("boardEnabled") is not bool(self.plan["board"]["enabled"]):
            # Board ON and OFF are different approvals; a plan that disagrees with the grant it
            # pins is not a trial whose membership or sharing can be trusted.
            refuse("peer_grant_mismatch", field="boardConfig.boardEnabled")
        if self._rolling():
            # §4.1.2: the live grant must name the same membership policy the plan declares,
            # and its deadline must cover the plan's trial deadline — a grant that expires
            # first would let later generations run past their authorization.
            if board.get("membershipPolicy") != "rolling_generation_v1":
                refuse("peer_grant_mismatch", field="boardConfig.membershipPolicy",
                       membershipPolicy=board.get("membershipPolicy"))
            deadline = _instant_or_none(grant.get("deadline")
                                        or document["record"].get("deadline"))
            trial_deadline = _instant_or_none(self.plan["limits"]["trialDeadlineAt"])
            if deadline is None or trial_deadline is None or deadline < trial_deadline:
                refuse("peer_grant_mismatch", field="deadline",
                       reason="grant_deadline_before_trial_deadline")
        bound = shown.get("run")
        facts = self.facts()
        if bound and facts.get("runId") is None:
            refuse("peer_grant_already_bound", grantId=document["grantId"],
                   runId=bound.get("id"))
        self._record("grant_revalidated", grantId=document["grantId"],
                     objectiveBytes=len(document["objectiveText"].encode("utf-8")))
        return {"document": document, "grant": grant, "bound": bound}

    def _ensure_run(self, grant):
        facts = self.facts()
        if facts.get("runId"):
            # A restart adopts the Run it already created; it never creates a second population.
            shown = self.native.run_show(facts["runId"])
            run = shown.get("run") or {}
            self._record("run_adopted", runId=facts["runId"],
                         generation=run.get("consumer_generation"))
            return {"runId": facts["runId"], "generation": run.get("consumer_generation")}
        try:
            created = self.native.run_create_granted(
                objective=grant["document"]["objectiveText"],
                grant=grant["document"]["grantId"])
        except NativeOutcomeUnknown as unknown:
            # The Run may exist. Recording that keeps the controller slot occupied; retrying would
            # be a second Run under one grant.
            self._record("run_create_unknown", reason=unknown.code,
                         details=unknown.details)
            return None
        except Refusal as refusal:
            if refusal.code in OWNER_LOSS_CODES:
                raise ControllerOwnerLost(refusal.code, **refusal.details)
            self._record("run_create_failed", code=refusal.code, details=refusal.details)
            return None
        run = created.get("run") or {}
        run_id = run.get("id")
        if not run_id:
            self._record("run_create_unknown", reason="no_run_in_receipt")
            return None
        self._record("run_created", runId=run_id,
                     generation=run.get("consumer_generation"),
                     effectsApplied=created.get("effectsApplied"))
        return {"runId": run_id, "generation": run.get("consumer_generation")}

    def _dispatch(self, grant, run):
        facts = self.facts()
        base_prompt = self.plan["task"]["prompt"]
        launch = plan_module.launch_config(self.plan)
        started = []
        for member in self.assignment["members"]:
            member_id = member["memberId"]
            if member_id in facts["members"]:
                continue
            self._write_evaluator_binding(member, run)
            outcome = self.lifecycle.start(
                member=member, run_id=run["runId"],
                prompt=self._member_prompt(member_id, base_prompt),
                launch=launch, trial_id=self.plan["trialId"],
                generation=1 if self._rolling() else None)
            if outcome.status != STARTED:
                # Roster sequencing stays here: the unit journals this member's own answer, the
                # controller records the abort and skips every member after it. No replacement and
                # no second attempt — an unknown start keeps its slot until a positive reconcile.
                self._record("start_aborted", reason=outcome.reason, memberId=member_id)
                self._abort_remaining(member_id, outcome.reason)
                return
            started.append((member_id, outcome.dispatch_id))
        if len(started) > 1:
            observed = [datetime.fromisoformat(record["observedAt"])
                        for record in self._records()
                        if record.get("event") == "worker_started"]
            skew = (max(observed) - min(observed)).total_seconds() * 1000
            limit = self.plan["limits"]["launchSkewMs"]
            if skew > limit:
                self._record("launch_skew_exceeded", skewMs=round(skew, 3), limitMs=limit)
                # The predeclared rule aborts the group; it does not silently shrink the team.
                self._record("start_aborted", reason="launch_skew", skewMs=round(skew, 3))

    def _plan_member(self, member_id):
        """The plan row for one assignment member; `{}` when the id is not in the plan."""
        for member in self.plan["members"]:
            if member["memberId"] == member_id:
                return member
        return {}

    def _member_prompt(self, member_id, base_prompt):
        """Role-aware dispatch prompt: the plan's `members[].role` addendum, if any."""
        return roles_module.member_prompt(self._plan_member(member_id), base_prompt)

    def _write_evaluator_binding(self, member, run):
        """Hand this member its submit identity, in its own worktree, before it starts.

        Best-effort by design: the binding is how a candidate reaches the evaluator, not a
        precondition for doing the research work. A failure is recorded (and reaches the summary as
        `evaluator_binding_unwritten`) instead of aborting a group that is otherwise fine.
        """
        evaluator = self.assignment.get("evaluator") or None
        if not evaluator:
            return
        member_id = member["memberId"]
        try:
            worker_module.write_binding(
                member.get("worktree") or member["worktree"],
                trial_id=self.plan["trialId"], run_id=run["runId"], member_id=member_id,
                root=evaluator["root"], config=evaluator["config"],
                entry=evaluator.get("entry"))
        except Refusal as refusal:
            self._record("evaluator_binding_failed", memberId=member_id, code=refusal.code)
            return
        self._record("evaluator_binding_written", memberId=member_id, runId=run["runId"])

    def _abort_remaining(self, failed_member, reason):
        """Record the members after an aborted start, so none of them is "still running".

        The group is not partially dispatched and not silently shrunk: every unattempted member is
        recorded as skipped with the reason, which is what makes the Run's final row count equal
        the planned population.
        """
        seen = False
        for member in self.assignment["members"]:
            member_id = member["memberId"]
            if member_id == failed_member:
                seen = True
                continue
            if not seen:
                continue
            if member_id in self.facts()["members"]:
                continue
            self._record("worker_start_skipped", memberId=member_id, reason=reason)

    # -- cutoff / quiesce ------------------------------------------------------------------

    def _member_cutoff(self, member_id):
        facts = self.facts()
        started = (facts["members"].get(member_id) or {}).get("startedAt")
        if not started:
            return None
        limit = datetime.fromisoformat(self.plan["limits"]["trialDeadlineAt"])
        allowance = timedelta(milliseconds=self.plan["limits"]["perWorkerDurationMs"])
        return min(datetime.fromisoformat(started) + allowance, limit)

    def _stop_requested(self):
        marker = Path(self.assignment["stateDir"]) / "stop.v1.json"
        if not marker.is_file():
            return None
        try:
            return json.loads(marker.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            # The marker exists but its content is unknown; the stop still stands.
            return {"reason": "unreadable_stop_marker"}

    def _pending_intents(self):
        return [record for record in self.intents.read()
                if not record.get("consumedByController")]

    def _watch(self, grant, run):
        board = self.plan["board"]["enabled"]
        while True:
            facts = self.facts()
            stop = self._stop_requested()
            intents = self._pending_intents()
            release = any(record.get("intent") == "release" for record in intents)
            # Read the Run's lifecycle inbox before deciding anything from the clock. A settled
            # `worker_done` is evidence a member is terminal; an elapsed allowance is not.
            self._consume_mail(run)
            facts = self.facts()
            now = self._clock()
            for member in self.assignment["members"]:
                member_id = member["memberId"]
                state = facts["members"].get(member_id, {})
                if member_id in facts["cutoff"] or state.get("state") != "started":
                    continue
                completion = facts["completed"].get(member_id)
                if completion is not None:
                    # The worker reported before its allowance ended: this member's stop is a
                    # finished turn, not a truncated one, whatever the other members are doing.
                    reason = "completed"
                else:
                    intent = next((record for record in intents
                                   if record.get("intent") == "cutoff"
                                   and record.get("memberId") in (None, member_id)), None)
                    cutoff_at = self._member_cutoff(member_id)
                    if stop is None and intent is None \
                            and (cutoff_at is None or now < cutoff_at):
                        continue
                    reason = (intent or {}).get("reason") or (stop or {}).get("reason") \
                        or "deadline"
                fence = None
                if board:
                    # Revoke before waiting for quiescence: the fence must not depend on settlement.
                    try:
                        fence = self.native.board_revoke_member(
                            run=run["runId"], dispatch=state["dispatchId"], reason=reason)
                    except Refusal as refusal:
                        fence = {"error": refusal.code}
                        self._record("board_fence_failed", memberId=member_id,
                                     code=refusal.code)
                if completion is not None:
                    self._record("completion", memberId=member_id, reason=reason,
                                 outcome=completion.get("outcome"),
                                 dispatchId=completion.get("dispatchId"), fence=fence)
                else:
                    self._record("cutoff", memberId=member_id, reason=reason, fence=fence)
                self.lifecycle.stop(member_id, state["dispatchId"], reason)
            facts = self.facts()
            if not self._all_finished():
                self._sleep(self._poll_seconds())
                continue
            termination = facts.get("termination") or self._termination_reason(facts)
            if not facts.get("termination"):
                self._record("run_termination", reason=termination)
            if stop is not None and board and not facts.get("boardClosed"):
                # The whole-Run fence: one close at trial stop, after every member was revoked.
                self._close_board(run["runId"])
            if release:
                self._release(grant, run)
                return
            if not facts.get("quiescentRecorded"):
                self._record("quiescent", phase="awaiting_release", reason=termination)
            self._await_release(grant, run)
            return

    # -- rolling generations (plan v2 `lifecycle.mode == "rolling_generation") -----------------

    def _rolling(self):
        return (self.plan.get("lifecycle") or {}).get("mode") == "rolling_generation"

    def _watch_rolling(self, grant, run):
        """Per-member generation rotation instead of one Run-wide cutoff.

        A member whose Dispatch settles for a rotation reason (a current-generation
        `worker_done`, or its per-generation duration elapsing) records
        `generation_awaiting_capture` and waits for the scheduler's capture → reset →
        `generation_release_and_respawn` intent; only then is the Dispatch released and the
        next generation dispatched into the same worktree. A member the scheduler freezes
        (`generation_freeze`) or whose respawn cannot be proven (`generation_frozen`) keeps
        its settled Dispatch and never blocks a healthy peer in the same Run — the Run-wide
        `awaiting_release` phase is reached only when every member is done, failed or frozen.
        """
        lifecycle_cfg = self.plan["lifecycle"]
        board = self.plan["board"]["enabled"]
        prompt = self.plan["task"]["prompt"]
        launch = plan_module.launch_config(self.plan)
        trial_id = self.plan["trialId"]
        trial_deadline = _instant_or_none(self.plan["limits"]["trialDeadlineAt"])
        while True:
            intents = self._pending_intents()
            release = any(record.get("intent") == "release" for record in intents)
            # Read the Run's lifecycle inbox before deciding anything from the clock, same
            # as `_watch`: a settled `worker_done` is evidence, an elapsed clock is not.
            self._consume_mail(run)
            facts = self.facts()
            now = self._clock()
            stop = self._stop_requested()
            trial_cutoff = any(record.get("intent") == "cutoff"
                               and record.get("memberId") is None for record in intents)
            trial_ending = stop is not None or release or trial_cutoff \
                or (trial_deadline is not None and now >= trial_deadline)

            # Pass 1: settle live Dispatches whose generation or the Run has ended.
            for member in self.assignment["members"]:
                member_id = member["memberId"]
                state = facts["members"].get(member_id) or {}
                if state.get("state") != "started":
                    continue
                generation = facts["generations"].get(member_id, 1)
                done = facts["completed"].get(member_id)
                completion = done if (done is not None
                                      and (done.get("generation") or 1) == generation) \
                    else None
                reason = None
                rotation = None
                if completion is not None:
                    reason = "completed"
                else:
                    scoped = next((record for record in intents
                                   if record.get("intent") == "cutoff"
                                   and record.get("memberId") == member_id), None)
                    # A scheduler `generation_rotate` names one (member, generation): it is a
                    # rotation stop like `generation_duration`, never a member-scoped cutoff
                    # (which retires). Matching the live generation keeps a stale intent from
                    # killing the next one — the same discipline the dispatchId index gives
                    # `worker_done`.
                    rotate = next((record for record in intents
                                   if record.get("intent") == "generation_rotate"
                                   and record.get("memberId") == member_id
                                   and record.get("generation") == generation), None)
                    if trial_ending:
                        reason = ((stop or {}).get("reason")
                                  or (scoped or {}).get("reason") or "trial_deadline")
                    elif scoped is not None:
                        reason = scoped.get("reason") or "cutoff"
                    elif rotate is not None:
                        rotation = rotate.get("reason") or "silence_timeout"
                        reason = rotation
                    else:
                        cutoff_at = self._generation_cutoff(state, lifecycle_cfg,
                                                            trial_deadline)
                        if cutoff_at is not None and now >= cutoff_at:
                            reason = ("trial_deadline"
                                      if trial_deadline is not None
                                      and now >= trial_deadline
                                      else "generation_duration")
                if reason is None:
                    continue
                fence = self._fence_member(run, member_id, state, reason, board)
                if completion is not None:
                    self._record("completion", memberId=member_id, reason=reason,
                                 outcome=completion.get("outcome"),
                                 dispatchId=completion.get("dispatchId"),
                                 generation=generation, fence=fence)
                elif rotation is not None or reason == "generation_duration":
                    # A rotation stop, not a Run cutoff: journaled per generation so the
                    # scheduler's capture step and a restart can tell the two apart.
                    self._record("generation_ended", memberId=member_id,
                                 generation=generation, reason=reason,
                                 dispatchId=state.get("dispatchId"), fence=fence)
                else:
                    self._record("cutoff", memberId=member_id, reason=reason, fence=fence)
                self.lifecycle.stop(member_id, state.get("dispatchId"), reason)

            # Pass 2: rotation bookkeeping on settled Dispatches.
            for member in self.assignment["members"]:
                self._advance_rolling_member(
                    member, run, intents, now, trial_ending,
                    lifecycle_cfg, prompt, launch, trial_id)

            facts = self.facts()
            if not self._rolling_finished(facts, trial_ending=trial_ending):
                self._sleep(self._poll_seconds())
                continue
            termination = facts.get("termination") or self._termination_reason(facts)
            if not facts.get("termination"):
                self._record("run_termination", reason=termination)
            if stop is not None and board and not facts.get("boardClosed"):
                self._close_board(run["runId"])
            if release:
                self._release(grant, run)
                return
            if not facts.get("quiescentRecorded"):
                self._record("quiescent", phase="awaiting_release", reason=termination)
            self._await_release(grant, run)
            return

    def _generation_cutoff(self, state, lifecycle_cfg, trial_deadline):
        """When this generation's Dispatch must stop: its own duration, bounded by the trial."""
        started = state.get("startedAt")
        if not started:
            return None
        start_at = _instant_or_none(started)
        if start_at is None:
            return None
        end = start_at + timedelta(
            milliseconds=lifecycle_cfg["perGenerationDurationMs"])
        if trial_deadline is not None and trial_deadline < end:
            end = trial_deadline
        return end

    def _fence_member(self, run, member_id, state, reason, board):
        if not board:
            return None
        # Revoke before waiting for quiescence: the fence must not depend on settlement.
        try:
            return self.native.board_revoke_member(
                run=run["runId"], dispatch=state.get("dispatchId"), reason=reason)
        except Refusal as refusal:
            self._record("board_fence_failed", memberId=member_id, code=refusal.code)
            return {"error": refusal.code}

    def _member_scoped_cutoff(self, intents, member_id):
        return next((record for record in intents
                     if record.get("intent") == "cutoff"
                     and record.get("memberId") == member_id), None)

    def _advance_rolling_member(self, member, run, intents, now, trial_ending,
                                lifecycle_cfg, prompt, launch, trial_id):
        """One settled member's rotation step: await capture, release, cooldown, respawn.

        Runs once per watch pass per member; every step is journaled so a restart folds the
        same position instead of repeating an RPC. A frozen member is retired in place —
        `generation_retired` — and a member-scoped cutoff or a trial-wide ending retires the
        settled Dispatch without rotating it.
        """
        member_id = member["memberId"]
        facts = self.facts()
        state = facts["members"].get(member_id) or {}
        mstate = state.get("state")
        generation = facts["generations"].get(member_id, 1)
        if mstate == "unverifiable" and member_id not in facts["frozenMembers"]:
            # A rotation stop that could not be proven settles nothing: the member freezes in
            # place — named, not retried — and its Dispatch keeps the Run unresolved at release
            # rather than being claimed back. Peers are unaffected.
            self._record("generation_frozen", memberId=member_id,
                         generation=generation, reason="stop_unproven")
            return
        if mstate not in ("stopped", "released"):
            return
        # The scheduler's freeze intent becomes this controller's own `generation_frozen`
        # record — the slot log is the single source both sides fold.
        freeze_intent = next((record for record in intents
                              if record.get("intent") == "generation_freeze"
                              and record.get("memberId") == member_id
                              and record.get("generation") == generation), None)
        if freeze_intent is not None and member_id not in facts["frozenMembers"]:
            self._record("generation_frozen", memberId=member_id,
                         generation=generation,
                         reason=freeze_intent.get("reason") or "scheduler_freeze")
            facts = self.facts()
        frozen = facts["frozenMembers"].get(member_id) or {}
        scoped = self._member_scoped_cutoff(intents, member_id)
        if mstate == "stopped" and member_id in facts["frozenMembers"]:
            self._record("generation_retired", memberId=member_id,
                         generation=generation,
                         reason=frozen.get("reason") or "frozen")
            return
        if trial_ending or scoped is not None:
            if mstate == "released":
                # The Dispatch is already released; only the member's place in the Run ends.
                self._record("generation_retired", memberId=member_id,
                             generation=generation,
                             reason=(scoped or {}).get("reason") or "trial_ended")
            return
        if member_id in facts["frozenMembers"]:
            self._record("generation_retired", memberId=member_id,
                         generation=generation,
                         reason=frozen.get("reason") or "frozen")
            return
        if mstate == "stopped":
            awaiting = facts["awaitingCapture"].get(member_id)
            if not awaiting or awaiting.get("generation") != generation:
                self._record("generation_awaiting_capture", memberId=member_id,
                             generation=generation,
                             dispatchId=state.get("dispatchId"))
                awaiting = {"generation": generation}
            intent = next((record for record in intents
                           if record.get("intent") == "generation_release_and_respawn"
                           and record.get("memberId") == member_id
                           and record.get("generation") == generation), None)
            if intent is None:
                return
            dispatch_id = state.get("dispatchId")
            if dispatch_id and dispatch_id not in facts["releasedDispatch"]:
                if not state.get("stopSettled"):
                    return
                # The double gate: a settled stop *and* scheduler capture are both proven
                # before this Dispatch is given back; the release itself is journaled by
                # `worker_released`, and `generation_released` names the rotation boundary.
                self.lifecycle.release(member_id, dispatch_id)
                facts = self.facts()
                if (facts["members"].get(member_id) or {}).get("dispatchId") \
                        not in facts["releasedDispatch"]:
                    return  # release unproven; retried on the next pass
            self._record("generation_released", memberId=member_id,
                         generation=generation, dispatchId=dispatch_id)
            facts = self.facts()
            state = facts["members"].get(member_id) or {}
            mstate = state.get("state")
        if mstate != "released":
            return
        if generation >= lifecycle_cfg["maxGenerationsPerSlot"]:
            self._record("generation_retired", memberId=member_id,
                         generation=generation, reason="max_generations_per_slot")
            return
        stamp = facts["releaseStamps"].get((member_id, generation))
        earliest = now
        released_at = _instant_or_none(stamp) if stamp else None
        if released_at is not None:
            earliest = released_at + timedelta(
                milliseconds=lifecycle_cfg["respawnCooldownMs"])
        if now < earliest:
            return
        self._respawn_member(member, run, generation + 1, prompt, launch, trial_id)

    def _respawn_member(self, member, run, generation, prompt, launch, trial_id):
        """Dispatch the next generation into the same (already reset) worktree.

        Any non-`started` outcome freezes *this member only*: `generation_frozen` is
        journaled, and for `launch_unproven` the member-scoped cutoff intent that
        `MemberLifecycle.start` already appended settles the unproven Dispatch through the
        normal stop path while every peer keeps rotating.
        """
        member_id = member["memberId"]
        # The evaluator binding lives in the worktree, so the generation reset removed it;
        # rewrite before the Dispatch exists, exactly as the initial dispatch does.
        self._write_evaluator_binding(member, run)
        prompt = self._generation_prompt(member, run, generation, prompt)
        outcome = self.lifecycle.start(
            member=member, run_id=run["runId"], prompt=prompt, launch=launch,
            trial_id=trial_id, generation=generation)
        if outcome.status == STARTED:
            return
        self._record("generation_frozen", memberId=member_id, generation=generation,
                     reason=outcome.reason or "start_failed")

    # -- cold-start snapshot (peer-long-horizon §4.3.2, issue #609 / M1b) -------------------
    #
    # Only `gen >= 2` prompts carry the bounded Board/integrator snapshot; the running Worker
    # stays pull-only (it reads the Board itself through the ordinary verbs). Every read is
    # best-effort: a Board or git failure degrades to the base prompt plus a journaled gap,
    # never a blocked respawn.

    _SNAPSHOT_PAGE_LIMIT = 200
    _SNAPSHOT_MAX_PAGES = 8
    _SNAPSHOT_MAX_POSTS = 256

    def _generation_prompt(self, member, run, generation, prompt):
        """The prompt one respawned generation starts with: role block, base text, snapshot."""
        prompt = self._member_prompt(member["memberId"], prompt)
        if generation < 2 or not self.plan["board"]["enabled"]:
            return prompt
        try:
            snapshot = self._cold_start_snapshot(member, run, generation)
        except Exception as error:  # noqa: BLE001 - enrichment never blocks a respawn
            self._record("cold_start_snapshot_failed", memberId=member["memberId"],
                         generation=generation, detail=type(error).__name__)
            return prompt
        if not snapshot:
            return prompt
        self._record("cold_start_snapshot", memberId=member["memberId"],
                     generation=generation, bytes=len(snapshot.encode("utf-8")))
        return prompt + "\n\n" + snapshot

    def _cold_start_snapshot(self, member, run, generation):
        return board_protocol.compile_onboarding_snapshot(
            posts=self._snapshot_posts(run["runId"]),
            main_head=self._member_head(member),
            merge_records=self._merge_records(),
            generation=generation,
            max_bytes=self.plan["lifecycle"]["coldStartContextMaxBytes"],
            now=self._clock(), budget=self._budget_status())

    def _budget_status(self):
        """The scheduler's `budget-status.json`, or None — budget warnings ride the snapshot."""
        try:
            value = json.loads(
                (Path(self.assignment["stateDir"]) / "budget-status.json")
                .read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return None
        return value if isinstance(value, dict) else None

    def _snapshot_posts(self, run_id):
        """Every post that can classify into a snapshot section, as full `board-inspect` detail.

        Metadata pages carry tags but no body, so only posts with at least one controlled tag
        are re-read through `post=` — a free-form post classifies `other` and contributes
        nothing. Page and detail reads are bounded; hitting either bound is a journaled gap,
        not silent truncation.
        """
        metas, cursor, pages = [], None, 0
        while pages < self._SNAPSHOT_MAX_PAGES:
            try:
                result = self.native.board_inspect(run_id, cursor=cursor,
                                                   limit=self._SNAPSHOT_PAGE_LIMIT)
            except Exception as error:  # noqa: BLE001 - a read gap degrades the snapshot
                self._record("cold_start_board_gap", runId=run_id, page=pages,
                             detail=type(error).__name__)
                break
            page = (result or {}).get("page") or {}
            batch = page.get("posts") or []
            if not batch:
                break
            metas.extend(batch)
            pages += 1
            if not page.get("hasMore") or page.get("nextSince") is None:
                break
            cursor = page["nextSince"]
        else:
            self._record("cold_start_snapshot_truncated", runId=run_id,
                         reason="page_bound", pages=pages)
        # Every controlled tag can change the snapshot: `retire` releases claims,
        # `suggestion_reply` answers suggestions and `patch_summary` names the branches a
        # merge verdict releases — dropping any of them would show a Worker state that
        # already moved on.
        controlled = [meta for meta in metas
                      if any(tag in board_protocol.TAGS
                             for tag in board_protocol.tags_of(meta))]
        if len(controlled) > self._SNAPSHOT_MAX_POSTS:
            self._record("cold_start_snapshot_truncated", runId=run_id,
                         reason="post_bound", posts=len(controlled))
            controlled = controlled[:self._SNAPSHOT_MAX_POSTS]
        posts = []
        for meta in controlled:
            post_id = board_protocol.post_id(meta)
            if not post_id:
                continue
            try:
                detail = self.native.board_inspect(run_id, post=post_id)
            except Exception as error:  # noqa: BLE001
                self._record("cold_start_board_gap", runId=run_id, postId=post_id,
                             detail=type(error).__name__)
                continue
            post = (detail or {}).get("post")
            if isinstance(post, dict):
                posts.append(post)
        posts.sort(key=lambda post: (board_protocol.post_seq(post),
                                     board_protocol.post_id(post)))
        return posts

    def _merge_records(self):
        """Parsed `<stateDir>/integrator.jsonl`; absent file or corrupt lines are skipped."""
        try:
            from . import integrator as integrator_module
            name = integrator_module.INTEGRATOR_JOURNAL
        except Exception:  # the journal name is stable even before the module imports
            name = "integrator.jsonl"
        records = []
        try:
            lines = (Path(self.assignment["stateDir"]) / name).read_text(
                encoding="utf-8").splitlines()
        except OSError:
            return records
        for line in lines:
            line = line.strip()
            if not line:
                continue
            try:
                value = json.loads(line)
            except ValueError:
                continue
            if isinstance(value, dict):
                # `board_protocol` reads verdicts from `result`/`branch`/`headSha`; the
                # journal's own names are `type`/`sourceBranch`/`sourceSha`, so the row is
                # translated here rather than teaching the Board contract a second schema.
                if "result" not in value and isinstance(value.get("type"), str):
                    value["result"] = value["type"]
                records.append(value)
        return records

    def _member_head(self, member):
        """`HEAD` of the member's just-reset worktree — the `main` this generation builds on."""
        worktree = member.get("worktree")
        if not worktree:
            return None
        try:
            completed = subprocess.run(
                ["git", "-C", str(worktree), "rev-parse", "HEAD"],
                stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL, timeout=10, check=False)
        except (OSError, subprocess.SubprocessError):
            return None
        if completed.returncode != 0:
            return None
        return completed.stdout.decode("utf-8", "replace").strip() or None

    def _rolling_finished(self, facts, *, trial_ending):
        """Every member is done, failed, frozen or unverifiable — none still rotating.

        `released` is *not* finished: it is the between-generations state, resolved by the
        next pass (retire, cooldown-expired respawn, or freeze). A `stopped` member counts
        as finished only when it is not waiting on this generation's scheduler capture —
        or when the Run itself is ending (`trial_ending`), where capture is moot and the
        release path gives the Dispatch back instead.
        """
        for member in self.assignment["members"]:
            member_id = member["memberId"]
            state = (facts["members"].get(member_id) or {}).get("state")
            if state is None or state in ("started", "released"):
                return False
            if state == "stopped" and not trial_ending:
                awaiting = facts["awaitingCapture"].get(member_id)
                generation = facts["generations"].get(member_id, 1)
                if awaiting and awaiting.get("generation") == generation:
                    return False
        return True

    # -- completion consumption ------------------------------------------------------------

    def _consume_mail(self, run):
        """Drain the Run's FIFO lifecycle inbox once, journaling what each delivery carried.

        The Run owner is the only party that may consume this mailbox (M0 §3 consume/ACK).
        `check` without `--wait` hands over the outstanding batch; the next call carries
        `--ack <deliveryId>`, so a crash before that call replays the batch instead of losing it.
        An unreadable mailbox is recorded once and never ends the Run: the per-member cutoff
        stays enforced without it.
        """
        ack = None
        seen = set(self.facts().get("messages") or {})
        while True:
            try:
                receipt = self.native.check_run(run["runId"], ack=ack)
            except NativeOutcomeUnknown as unknown:
                self._note_mailbox_failure(unknown.code)
                return
            except Refusal as refusal:
                if refusal.code in OWNER_LOSS_CODES:
                    raise ControllerOwnerLost(refusal.code, **refusal.details)
                self._note_mailbox_failure(refusal.code)
                return
            if not isinstance(receipt, dict):
                self._note_mailbox_failure("unexpected_receipt")
                return
            self._note_mailbox_recovery()
            delivery = receipt.get("deliveryId")
            messages = [message for message in (receipt.get("messages") or [])
                        if isinstance(message, dict)]
            if messages:
                if not delivery:
                    # Messages without a delivery id cannot be acknowledged; journal the shape
                    # instead of claiming a consumption that never advanced the FIFO.
                    self._record("mailbox_delivery", deliveryId=None, unacknowledgeable=True,
                                 messages=[{"id": message.get("id"),
                                            "type": message.get("type")}
                                           for message in messages])
                    return
                if delivery != ack and delivery not in self.facts()["deliveries"]:
                    # Journal the rows before the delivery record: the delivery record is the
                    # dedupe key, so writing it first would make this same batch look replayed.
                    for message in messages:
                        self._record_message(message, seen)
                    self._record("mailbox_delivery", deliveryId=delivery,
                                 messages=[{"id": message.get("id"),
                                            "type": message.get("type")}
                                           for message in messages])
            if not delivery or delivery == ack:
                # Nothing outstanding, or a server that replayed an already-acknowledged batch
                # without answering the ack: stop rather than spin on the same rows.
                return
            ack = delivery

    def _note_mailbox_failure(self, code):
        if self.facts().get("mailboxError") == code:
            return
        self._record("mailbox_check_failed", code=code)

    def _note_mailbox_recovery(self):
        if self.facts().get("mailboxError"):
            self._record("mailbox_check_recovered")

    def _record_message(self, message, seen):
        message_id = message.get("id")
        if message_id and message_id in seen:
            # At-least-once delivery: an unacknowledged batch replays, so journalling is keyed on
            # the message id rather than on how many times the batch was handed over.
            return
        if message_id:
            seen.add(message_id)
        payload = message_payload(message)
        if message.get("type") != "worker_done":
            if message.get("type") in _UNHANDLED_TYPES:
                self._record("mailbox_unhandled", messageId=message_id,
                             messageType=message.get("type"))
            return
        member_id, stale = self._member_for_completion(payload)
        if member_id is None:
            self._record("worker_done_unattributed", messageId=message_id,
                         dispatchId=payload.get("dispatchId"),
                         taskId=payload.get("taskId"))
            return
        if stale:
            # A replayed `worker_done` for a Dispatch that is not the member's current one —
            # typical after a generation rotation. It is evidence about the past generation,
            # never a completion of the live one.
            index = (self.facts().get("dispatchIndex") or {}).get(
                payload.get("dispatchId")) or {}
            self._record("worker_done_stale_generation", memberId=member_id,
                         messageId=message_id, dispatchId=payload.get("dispatchId"),
                         taskId=payload.get("taskId"), generation=index.get("generation"))
            return
        details = {"memberId": member_id, "messageId": message_id,
                   "dispatchId": payload.get("dispatchId"),
                   "taskId": payload.get("taskId"),
                   "outcome": payload.get("outcome")}
        if self._rolling():
            details["generation"] = self.facts()["generations"].get(member_id, 1)
        self._record("worker_done", **details)

    def _member_for_completion(self, payload):
        """`(memberId, stale)`: which member a `worker_done` belongs to, and whether the
        Dispatch it names is an older generation's (the `dispatchId -> (memberId,
        generation)` index `fold` keeps for exactly this check)."""
        facts = self.facts()
        dispatch = payload.get("dispatchId")
        task = payload.get("taskId")
        for member in self.assignment["members"]:
            state = facts["members"].get(member["memberId"]) or {}
            if dispatch and state.get("dispatchId") == dispatch:
                return member["memberId"], False
            if not dispatch and task and state.get("taskId") == task:
                return member["memberId"], False
        if dispatch:
            hit = (facts.get("dispatchIndex") or {}).get(dispatch)
            member_ids = {member["memberId"] for member in self.assignment["members"]}
            if hit and hit.get("memberId") in member_ids:
                return hit["memberId"], True
        return None, False

    def _termination_reason(self, facts):
        """Why this Run ended: every member reported done, or the allowance/cutoff did.

        A Run is `completed` only when every planned member has a `worker_done`; one member's
        early report never speaks for the rest. Per-member deadlines and watchdog requests are
        the `cutoff` class; any other stop reason keeps its own name.
        """
        planned = [member["memberId"] for member in self.assignment["members"]]
        if planned and all(member_id in facts["completed"] for member_id in planned):
            return "completed"
        reasons = sorted({reason for reason in facts.get("cutoffReasons", {}).values()
                          if reason})
        if not reasons:
            return "unknown"
        if set(reasons) <= {"deadline", "trial_deadline", "watchdog"}:
            return "cutoff"
        return reasons[0] if len(reasons) == 1 else "mixed"

    def _all_finished(self):
        """No member is still running *and* every member has a recorded outcome.

        An unknown start counts as finished for scheduling: it is not progress, and retrying it
        would be the second population the design forbids. Its reservation is kept by the
        scheduler, which is a different fact from "this group still needs a cutoff".
        """
        facts = self.facts()
        for member in self.assignment["members"]:
            state = (facts["members"].get(member["memberId"]) or {}).get("state")
            if state is None or state == "started":
                return False
        return True

    def _await_release(self, grant, run):
        deadline = self._clock() + timedelta(
            milliseconds=self.plan["limits"]["stopGraceMs"]
            + self.plan["limits"]["evaluatorDrainMs"])
        if self.max_release_wait is not None:
            deadline = self._clock() + timedelta(seconds=self.max_release_wait)
        while True:
            # Check the intent once before the clock: a zero window means "ask now".
            if any(record.get("intent") == "release" for record in self._pending_intents()):
                self._release(grant, run)
                return
            if self._clock() >= deadline:
                break
            self._sleep(self._poll_seconds())
        # The scheduler did not capture in time. Exiting loses the owner identity, which blocks
        # release; that is reported as a gap, not papered over with a release nobody captured.
        self._record("owner_exit", reason="release_intent_absent",
                     phase="awaiting_release")

    def _release(self, grant, run):
        for member in self.assignment["members"]:
            member_id = member["memberId"]
            facts = self.facts()
            state = facts["members"].get(member_id) or {}
            dispatch_id = state.get("dispatchId")
            if not dispatch_id:
                # No Dispatch was ever recorded for this member: a refused start, a member skipped
                # after the group was aborted, or an unknown one. Nothing was dispatched, so there
                # is no terminal to give back.
                continue
            if dispatch_id in facts["releasedDispatch"]:
                # Release truth is per Dispatch: a member that rotated generations already gave
                # back earlier Dispatches, and `released[member]` names only the latest — the
                # check must be on *this* Dispatch, not on the member.
                continue
            if state.get("state") not in ("stopped", "failed", "done"):
                # `stopped` is a settled stop, `failed` is a start that failed before its agent
                # was ready, and `done` is a generation the rotation retired; each still owns the
                # terminal it created. An unproven stop (`started`, `unverifiable`, `released`
                # awaiting its next generation) is none of those: releasing it would claim a
                # settlement nobody proved.
                continue
            self.lifecycle.release(member_id, dispatch_id)
        facts = self.facts()
        termination = facts.get("termination") or self._termination_reason(facts)
        unresolved = []
        for member in self.assignment["members"]:
            member_id = member["memberId"]
            state = facts["members"].get(member_id) or {}
            dispatch_id = state.get("dispatchId")
            if dispatch_id and dispatch_id in facts["releasedDispatch"]:
                continue
            if self._holds_a_dispatch(facts, member_id):
                unresolved.append(member_id)
        if unresolved:
            self._record("run_retire_blocked", reason="unreleased_members",
                         members=unresolved)
            return self._record("quiescent", phase="unresolved", reason=termination)
        generation = facts.get("generation")
        if generation is None:
            shown = self.native.run_show(run["runId"])
            generation = (shown.get("run") or {}).get("consumer_generation")
        if self.plan["board"]["enabled"] and not facts.get("boardClosed"):
            # Close before retiring, not only on a trial stop: a normally finished Run is retired too,
            # and a Board left open on a retired Run reports `closedAt: null` for evidence that can
            # never be written again. Close is one-way and idempotent, so a stop-path close above is
            # simply not repeated here.
            self._close_board(run["runId"])
        try:
            self.native.run_retire_strict(run=run["runId"], generation=generation,
                                          decision="peer-trial-released")
        except (NativeOutcomeUnknown, Refusal) as error:
            self._record("run_retire_blocked", reason=getattr(error, "code", "error"))
            return self._record("quiescent", phase="unresolved", reason=termination)
        self._record("run_retired", runId=run["runId"], generation=generation)
        self._record("quiescent", phase="released", reason=termination)

    @staticmethod
    def _holds_a_dispatch(facts, member_id):
        """Whether anything about this member can still own a terminal.

        A start that failed before it created a Dispatch (a refused start, or a member skipped
        after the group was aborted) owns nothing, so it cannot block retirement. Everything else
        — started, unproven, unknown, or a failed start that did get a Dispatch — can.
        """
        state = facts["members"].get(member_id) or {}
        return not (state.get("state") == "failed" and not state.get("dispatchId"))

    def _close_board(self, run_id):
        """The whole-Run Board fence. Idempotent on the server: a repeat answers `changed: false`.

        A refusal is recorded as a gap and does not stop the release: the member revocations already
        removed access, and a Run that cannot be retired is a worse claim than a Board whose close is
        unproven.
        """
        try:
            closed = self.native.board_close(run_id)
        except Refusal as refusal:
            self._record("board_fence_failed", scope="run", code=refusal.code)
            return False
        self._record("board_closed", closed=closed)
        return True

    def _finish(self, phase):
        facts = self.facts()
        self._record("controller_final", phase=phase)
        return {"slotId": self.assignment["slotId"], "phase": phase,
                "runId": facts.get("runId"), "members": facts["members"],
                "completed": facts["completed"], "termination": facts.get("termination"),
                "released": facts["released"], "retired": facts["retired"],
                "gaps": facts["gaps"]}

    def _poll_seconds(self):
        return 1.0
