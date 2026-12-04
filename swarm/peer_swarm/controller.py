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
"""

import json
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

from coordinator_io import canonical, digest, directory_lock, LockBusy

from . import plan as plan_module
from .errors import Refusal, refuse
from .journal import AppendLog
from .native import NativeOutcomeUnknown, OWNER_LOSS_CODES

ASSIGNMENT_SCHEMA_VERSION = 1
SLOT_LOG = "controller.jsonl"
INTENTS = "intents.jsonl"

_SETTLED_STOP = ("stopped", "succeeded", "failed")
_RELEASED = ("released", "already_released")
_STOP_PENDING = ("running", "starting", "queued", "dispatched", "pending")


class ControllerOwnerLost(Refusal):
    """The controller can no longer prove the identity its owner actions require."""


def fold(records):
    """Fold a slot log into the facts the scheduler needs, in file order."""
    facts = {"runId": None, "generation": None, "members": {}, "cutoff": {},
             "usage": {}, "released": {}, "unknown": [], "failed": [], "phase": "prepared",
             "retired": False, "board": {}, "gaps": []}
    for record in records:
        event = record.get("event")
        details = record.get("details") or {}
        member = details.get("memberId")
        if event == "run_created":
            facts["runId"] = details.get("runId")
            facts["generation"] = details.get("generation")
            facts["phase"] = "running"
        elif event == "run_adopted":
            facts["runId"] = details.get("runId")
            facts["generation"] = details.get("generation")
            facts["phase"] = "running"
        elif event == "run_create_failed":
            # The Run was never created, so the group is terminal: the scheduler must be able to
            # tear the slot down instead of waiting for a watchdog that no controller will feed.
            facts["phase"] = "failed"
        elif event == "run_create_unknown":
            # The Run may exist. This is terminal for scheduling, but the scheduler keeps the
            # reservation because release cannot be proven.
            facts["phase"] = "owner_unavailable"
        elif event == "worker_started" and member:
            facts["members"][member] = {
                "dispatchId": details.get("dispatchId"), "taskId": details.get("taskId"),
                "state": "started", "startedAt": record.get("observedAt"),
            }
        elif event == "worker_start_unknown" and member:
            facts["members"][member] = {"dispatchId": None, "state": "unknown",
                                        "reason": details.get("reason")}
            facts["unknown"].append(member)
        elif event == "worker_start_skipped" and member:
            facts["members"][member] = {"dispatchId": None, "state": "failed",
                                        "reason": details.get("reason")}
            facts["failed"].append(member)
        elif event == "worker_start_failed" and member:
            facts["members"][member] = {"dispatchId": None, "state": "failed",
                                        "reason": details.get("error")}
            facts["failed"].append(member)
        elif event == "cutoff":
            key = member or "*"
            facts["cutoff"].setdefault(key, record.get("observedAt"))
        elif event == "worker_stopped" and member:
            facts["members"].setdefault(member, {})["state"] = "stopped"
            facts["members"][member]["stopSettled"] = bool(details.get("settled"))
        elif event == "worker_stop_unknown" and member:
            facts["members"].setdefault(member, {})["state"] = "unverifiable"
            facts["unknown"].append(member)
            facts["gaps"].append({"code": "worker_stop_unproven", "memberId": member})
        elif event == "usage_captured" and member:
            facts["usage"][member] = details
        elif event == "usage_unavailable" and member:
            facts["usage"][member] = {"final": None, "coverage": "unknown",
                                      "reason": details.get("reason")}
        elif event == "worker_released" and member:
            facts["released"][member] = details
        elif event == "worker_release_unknown" and member:
            # Not a release: a retained/pending/unknown answer leaves the resource in place, so it
            # must not count towards "every member was released".
            facts.setdefault("releaseFailures", {})[member] = {
                "state": "unknown", "reason": details.get("reason")}
            facts["gaps"].append({"code": "worker_release_unproven", "memberId": member})
        elif event == "run_retired":
            facts["retired"] = True
        elif event == "run_retire_blocked":
            facts["retireBlocked"] = details
        elif event == "quiescent":
            facts["phase"] = details.get("phase", "quiescent")
            facts["quiescentRecorded"] = True
        elif event == "board_closed":
            facts["boardClosed"] = True
        elif event == "owner_unavailable":
            facts["phase"] = "owner_unavailable"
            facts["gaps"].append({"code": "controller_owner_unavailable",
                                  "codeDetail": details.get("code")})
        elif event == "controller_failed":
            # Recorded just before `_finish("failed")`; honour it even if the process dies before
            # the `controller_final` line is written.
            facts["phase"] = "failed"
        elif event == "controller_final":
            # The controller's own terminal phase is authoritative; it is the last record and covers
            # every finish path (including owner_unavailable and a successful release).
            facts["phase"] = details.get("phase") or facts["phase"]
    return facts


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
        prompt = self.plan["task"]["prompt"]
        agent = self.plan["runtime"]["profile"]
        started = []
        for member in self.assignment["members"]:
            member_id = member["memberId"]
            if member_id in facts["members"]:
                continue
            try:
                # Dispatch on the assignment's selector, not the bare path: a peer trial's worktrees
                # are worktrees of the baseline repo, so several registrations scan the same path and
                # a plain path is `selector_ambiguous` while `path:` resolves to the owning worktree.
                result = self.native.worker_start(
                    prompt=prompt, worktree=member.get("selector") or member["worktree"],
                    agent=agent,
                    run=run["runId"], member=member_id,
                    title="%s/%s" % (self.plan["trialId"], member_id))
            except NativeOutcomeUnknown as unknown:
                self._record("worker_start_unknown", memberId=member_id, reason=unknown.code,
                             details=unknown.details)
                # No replacement and no second attempt: the unknown start keeps its slot until a
                # positive reconcile says otherwise.
                self._record("start_aborted", reason="unknown_start", memberId=member_id)
                self._abort_remaining(member_id, "unknown_start")
                return
            except Refusal as refusal:
                if refusal.code in OWNER_LOSS_CODES:
                    raise ControllerOwnerLost(refusal.code, **refusal.details)
                self._record("worker_start_failed", memberId=member_id, error=refusal.code,
                             details=refusal.details)
                self._record("start_aborted", reason="explicit_failure", memberId=member_id)
                self._abort_remaining(member_id, "explicit_failure")
                return
            state = result.get("state")
            if state != "ready":
                self._record("worker_start_failed", memberId=member_id, error=state or "unknown",
                             lastError=result.get("lastError"),
                             dispatchId=result.get("dispatchId"))
                self._record("start_aborted", reason="not_ready", memberId=member_id)
                self._abort_remaining(member_id, "not_ready")
                return
            self._record("worker_started", memberId=member_id,
                         dispatchId=result.get("dispatchId"),
                         taskId=result.get("taskId"))
            started.append((member_id, result.get("dispatchId")))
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
            now = self._clock()
            for member in self.assignment["members"]:
                member_id = member["memberId"]
                state = facts["members"].get(member_id, {})
                if member_id in facts["cutoff"] or state.get("state") != "started":
                    continue
                intent = next((record for record in intents
                               if record.get("intent") == "cutoff"
                               and record.get("memberId") in (None, member_id)), None)
                cutoff_at = self._member_cutoff(member_id)
                if stop is None and intent is None and (cutoff_at is None or now < cutoff_at):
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
                self._record("cutoff", memberId=member_id, reason=reason, fence=fence)
                self._stop_member(member_id, state["dispatchId"], reason)
            facts = self.facts()
            if not self._all_finished():
                self._sleep(self._poll_seconds())
                continue
            if stop is not None and board and not facts.get("boardClosed"):
                # The whole-Run fence: one close at trial stop, after every member was revoked.
                self._close_board(run["runId"])
            if release:
                self._release(grant, run)
                return
            if not facts.get("quiescentRecorded"):
                self._record("quiescent", phase="awaiting_release")
            self._await_release(grant, run)
            return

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

    def _stop_member(self, member_id, dispatch_id, reason):
        if not dispatch_id:
            return
        try:
            receipt = self.native.worker_stop(dispatch_id)
        except NativeOutcomeUnknown as unknown:
            self._record("worker_stop_unknown", memberId=member_id, dispatchId=dispatch_id,
                         reason=unknown.code)
            return
        except Refusal as refusal:
            if refusal.code in OWNER_LOSS_CODES:
                raise ControllerOwnerLost(refusal.code, **refusal.details)
            self._record("worker_stop_unknown", memberId=member_id, dispatchId=dispatch_id,
                         reason=refusal.code)
            return
        settled = (receipt.get("state") in _SETTLED_STOP
                   and not receipt.get("lastError"))
        if not settled:
            self._record("worker_stop_unknown", memberId=member_id, dispatchId=dispatch_id,
                         reason=receipt.get("lastError") or receipt.get("state"))
            return
        self._record("worker_stopped", memberId=member_id, dispatchId=dispatch_id,
                     state=receipt.get("state"), settled=True,
                     processAction=receipt.get("processAction"))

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
            if member_id in facts["released"]:
                continue
            dispatch_id = state.get("dispatchId")
            if not dispatch_id or state.get("state") != "stopped":
                # Release needs a settled Dispatch; an unproven stop has nothing to release, and
                # closing the terminal anyway would claim the exit evidence this runner lacks.
                continue
            try:
                receipt = self.native.worker_release(dispatch_id)
            except (NativeOutcomeUnknown, Refusal) as error:
                self._record("worker_release_unknown", memberId=member_id,
                             dispatchId=dispatch_id, reason=getattr(error, "code", "error"))
                continue
            state_name = receipt.get("state")
            if state_name in _RELEASED:
                self._record("worker_released", memberId=member_id, dispatchId=dispatch_id,
                             state=state_name)
            else:
                self._record("worker_release_unknown", memberId=member_id,
                             dispatchId=dispatch_id, reason=state_name,
                             detail=receipt.get("reason") or receipt.get("lastError"))
        facts = self.facts()
        unresolved = [member["memberId"] for member in self.assignment["members"]
                      if member["memberId"] not in facts["released"]
                      and member["memberId"] not in facts["failed"]]
        if unresolved:
            self._record("run_retire_blocked", reason="unreleased_members",
                         members=unresolved)
            return self._record("quiescent", phase="unresolved")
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
            return self._record("quiescent", phase="unresolved")
        self._record("run_retired", runId=run["runId"], generation=generation)
        self._record("quiescent", phase="released")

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
                "released": facts["released"], "retired": facts["retired"],
                "gaps": facts["gaps"]}

    def _poll_seconds(self):
        return 1.0


def slot_assignment(*, plan, plan_sha256, plan_file, group, members, working_dir,
                    archive_dir, state_dir, slot_id):
    """The document the scheduler writes before any controller terminal exists."""
    return {
        "schemaVersion": ASSIGNMENT_SCHEMA_VERSION,
        "slotId": slot_id,
        "trialId": plan["trialId"],
        "planSha256": plan_sha256,
        "planFile": str(plan_file),
        "group": group,
        "members": list(members),
        "workingDir": str(working_dir),
        "archiveDir": str(archive_dir),
        "stateDir": str(state_dir),
        "slotDir": str(Path(state_dir) / "slots" / slot_id),
        "board": {"enabled": bool(plan["board"]["enabled"])},
        "createdAt": datetime.now(timezone.utc).isoformat(),
    }


def assignment_digest(assignment):
    return digest(canonical(assignment))
