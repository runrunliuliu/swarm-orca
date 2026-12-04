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
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

from coordinator_io import canonical, digest, directory_lock, LockBusy

from . import plan as plan_module
from . import worker as worker_module
from .errors import Refusal, refuse
from .journal import AppendLog
from .native import NativeOutcomeUnknown, OWNER_LOSS_CODES

ASSIGNMENT_SCHEMA_VERSION = 1
SLOT_LOG = "controller.jsonl"
INTENTS = "intents.jsonl"

_SETTLED_STOP = ("stopped", "succeeded", "failed")
_RELEASED = ("released", "already_released")
_STOP_PENDING = ("running", "starting", "queued", "dispatched", "pending")

# Lifecycle messages a deterministic controller cannot act on. They are still consumed (the FIFO
# would otherwise block the completions behind them) but recorded as a gap, never as silence.
# `status` and `heartbeat` are routine and only appear in the delivery record.
_UNHANDLED_TYPES = frozenset({"question", "escalation", "decision_gate", "handoff",
                              "dispatch", "merge_ready"})


def message_payload(message):
    """The structured payload of one mailbox row, or `{}` when it is absent or not an object."""
    raw = message.get("payload") if isinstance(message, dict) else None
    if isinstance(raw, dict):
        return raw
    if isinstance(raw, str) and raw.strip():
        try:
            value = json.loads(raw)
        except ValueError:
            return {}
        return value if isinstance(value, dict) else {}
    return {}


class ControllerOwnerLost(Refusal):
    """The controller can no longer prove the identity its owner actions require."""


LAUNCH_CONFIRMED = "confirmed"
LAUNCH_UNPROVEN = "unproven"


def launch_receipt(requested, result):
    """What the plan pinned, what the runtime reports it launched, and whether they agree.

    A `ready` answer is not proof that the pinned launch was applied: the receipt (`launch` in the
    `worker-start` result) is the only thing that says so. A missing, malformed or disagreeing
    receipt is `verdict: unproven`, never a success filled in from `requested` — a launch nobody
    confirmed may be running the host's own model.

    Only the fields the plan pins are compared. An option the plan does not name is the agent's own
    configuration, which is why `model` is required by the plan: that is the one value default
    drift would otherwise decide.
    """
    record = {"requested": dict(requested), "effective": None,
              "verdict": LAUNCH_UNPROVEN, "detail": "receipt_absent"}
    receipt = result.get("launch") if isinstance(result, dict) else None
    if not isinstance(receipt, dict):
        return record
    effective = receipt.get("effective")
    if not isinstance(effective, dict):
        record["detail"] = "effective_absent"
        return record
    record["effective"] = effective
    echo = receipt.get("requested")
    if echo is not None and not isinstance(echo, dict):
        record["detail"] = "requested_malformed"
        return record
    for field, value in requested.items():
        if echo is not None and echo.get(field) != value:
            # The runtime received something other than what this controller sent.
            record["detail"] = "runtime_requested_mismatch"
            return record
        if effective.get(field) != value:
            record["detail"] = "runtime_effective_mismatch"
            return record
    record["verdict"] = LAUNCH_CONFIRMED
    record["detail"] = None
    return record


def fold(records):
    """Fold a slot log into the facts the scheduler needs, in file order."""
    facts = {"runId": None, "generation": None, "members": {}, "cutoff": {},
             "cutoffReasons": {}, "completed": {}, "messages": {}, "deliveries": {},
             "termination": None,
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
                "launch": details.get("launch"),
            }
        elif event == "worker_start_unknown" and member:
            facts["members"][member] = {"dispatchId": None, "state": "unknown",
                                        "reason": details.get("reason"),
                                        "launch": details.get("launch")}
            facts["unknown"].append(member)
        elif event == "worker_start_skipped" and member:
            facts["members"][member] = {"dispatchId": None, "state": "failed",
                                        "reason": details.get("reason")}
            facts["failed"].append(member)
        elif event == "worker_start_failed" and member:
            # The receipt's dispatch id is kept, not dropped: a `worker-start` that failed before its
            # agent was ready still owns the terminal it created (the CLI says so in `lastError`),
            # and `worker-release` — not `worker-stop` — is the verb that gives that terminal back.
            # The launch receipt is kept too: it is the only evidence of which pin the runtime
            # applied to a start that may have produced a Worker.
            facts["members"][member] = {"dispatchId": details.get("dispatchId"),
                                        "taskId": details.get("taskId"),
                                        "state": "failed",
                                        "reason": details.get("error"),
                                        "launch": details.get("launch")}
            facts["failed"].append(member)
        elif event == "launch_unproven" and member:
            facts["gaps"].append({"code": "worker_launch_unproven", "memberId": member,
                                  "detail": details.get("detail")})
        elif event == "evaluator_binding_failed" and member:
            # The Worker runs without a submit binding: its candidate cannot be evaluated, which the
            # summary must name instead of reporting "no submissions" as if nothing was tried.
            facts["gaps"].append({"code": "evaluator_binding_unwritten", "memberId": member,
                                  "detail": details.get("code")})
        elif event == "cutoff":
            key = member or "*"
            facts["cutoff"].setdefault(key, record.get("observedAt"))
            if details.get("reason"):
                facts["cutoffReasons"].setdefault(key, details["reason"])
        elif event == "mailbox_delivery":
            # One record per consumed FIFO batch; the message ids let a replayed, unacknowledged
            # batch be recognised instead of journalled twice.
            if details.get("deliveryId"):
                facts["deliveries"].setdefault(details["deliveryId"],
                                               record.get("observedAt"))
            for row in details.get("messages") or []:
                if isinstance(row, dict) and row.get("id"):
                    facts["messages"].setdefault(row["id"], row.get("type"))
        elif event == "worker_done" and member:
            # A report, not inferred idleness: it names the exact Dispatch the worker settled.
            facts["completed"][member] = {
                "dispatchId": details.get("dispatchId"), "taskId": details.get("taskId"),
                "outcome": details.get("outcome"), "messageId": details.get("messageId"),
                "observedAt": record.get("observedAt"),
            }
        elif event == "worker_done_unattributed":
            facts["gaps"].append({"code": "worker_done_unattributed",
                                  "dispatchId": details.get("dispatchId"),
                                  "messageId": details.get("messageId")})
        elif event == "mailbox_unhandled":
            facts["gaps"].append({"code": "peer_mailbox_message_unhandled",
                                  "memberId": member,
                                  "messageType": details.get("messageType"),
                                  "messageId": details.get("messageId")})
        elif event == "mailbox_check_failed":
            facts["mailboxError"] = details.get("code")
            facts["gaps"].append({"code": "completion_unobserved",
                                  "codeDetail": details.get("code")})
        elif event == "mailbox_check_recovered":
            facts["mailboxError"] = None
        elif event == "run_termination":
            facts["termination"] = details.get("reason")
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
        launch = plan_module.launch_config(self.plan)
        started = []
        for member in self.assignment["members"]:
            member_id = member["memberId"]
            if member_id in facts["members"]:
                continue
            self._write_evaluator_binding(member, run)
            try:
                # Dispatch on the assignment's selector, not the bare path: a peer trial's worktrees
                # are worktrees of the baseline repo, so several registrations scan the same path and
                # a plain path is `selector_ambiguous` while `path:` resolves to the owning worktree.
                result = self.native.worker_start(
                    prompt=prompt, worktree=member.get("selector") or member["worktree"],
                    agent=launch["agent"], model=launch.get("model"),
                    effort=launch.get("effort"),
                    backend_variant=launch.get("backendVariant"),
                    run=run["runId"], member=member_id,
                    title="%s/%s" % (self.plan["trialId"], member_id))
            except NativeOutcomeUnknown as unknown:
                self._record("worker_start_unknown", memberId=member_id, reason=unknown.code,
                             details=unknown.details, launch=launch_receipt(launch, None))
                # No replacement and no second attempt: the unknown start keeps its slot until a
                # positive reconcile says otherwise.
                self._record("start_aborted", reason="unknown_start", memberId=member_id)
                self._abort_remaining(member_id, "unknown_start")
                return
            except Refusal as refusal:
                if refusal.code in OWNER_LOSS_CODES:
                    raise ControllerOwnerLost(refusal.code, **refusal.details)
                self._record("worker_start_failed", memberId=member_id, error=refusal.code,
                             details=refusal.details,
                             launch=launch_receipt(launch, None))
                self._record("start_aborted", reason="explicit_failure", memberId=member_id)
                self._abort_remaining(member_id, "explicit_failure")
                return
            receipt = launch_receipt(launch, result)
            state = result.get("state")
            if state != "ready":
                # The receipt travels even here: a non-ready answer can still say which launch the
                # runtime applied, and the Dispatch id is what the operator path reconciles.
                self._record("worker_start_failed", memberId=member_id, error=state or "unknown",
                             lastError=result.get("lastError"),
                             dispatchId=result.get("dispatchId"),
                             taskId=result.get("taskId"), launch=receipt)
                self._record("start_aborted", reason="not_ready", memberId=member_id)
                self._abort_remaining(member_id, "not_ready")
                return
            self._record("worker_started", memberId=member_id,
                         dispatchId=result.get("dispatchId"),
                         taskId=result.get("taskId"), launch=receipt)
            if receipt["verdict"] != LAUNCH_CONFIRMED:
                # The Worker exists (`ready`), so the dispatch is kept and settled through the normal
                # cutoff → stop → release path. What is refused is the *claim* that the plan's pin
                # was applied: the group stops rather than continuing on an unproven launch.
                self._record("launch_unproven", memberId=member_id, detail=receipt["detail"],
                             dispatchId=result.get("dispatchId"),
                             effective=receipt["effective"])
                # Cut this member off now through the normal cutoff path (revoke → stop → release).
                # Recording the `cutoff` fact here instead would make `_watch` skip the member it
                # believes is already being stopped.
                self.intents.append({"intent": "cutoff", "reason": "launch_unproven",
                                     "memberId": member_id, "schemaVersion": 1})
                self._record("start_aborted", reason="launch_unproven", memberId=member_id)
                self._abort_remaining(member_id, "launch_unproven")
                return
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
                self._stop_member(member_id, state["dispatchId"], reason)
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
        member_id = self._member_for_completion(payload)
        if member_id is None:
            self._record("worker_done_unattributed", messageId=message_id,
                         dispatchId=payload.get("dispatchId"),
                         taskId=payload.get("taskId"))
            return
        self._record("worker_done", memberId=member_id, messageId=message_id,
                     dispatchId=payload.get("dispatchId"), taskId=payload.get("taskId"),
                     outcome=payload.get("outcome"))

    def _member_for_completion(self, payload):
        facts = self.facts()
        dispatch = payload.get("dispatchId")
        task = payload.get("taskId")
        for member in self.assignment["members"]:
            state = facts["members"].get(member["memberId"]) or {}
            if dispatch and state.get("dispatchId") == dispatch:
                return member["memberId"]
            if not dispatch and task and state.get("taskId") == task:
                return member["memberId"]
        return None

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
            if not dispatch_id:
                # No Dispatch was ever recorded for this member: a refused start, a member skipped
                # after the group was aborted, or an unknown one. Nothing was dispatched, so there
                # is no terminal to give back.
                continue
            if state.get("state") not in ("stopped", "failed"):
                # `stopped` is a settled stop and `failed` is a start that failed before its agent
                # was ready (it still owns the terminal it created). An unproven stop (`started`,
                # `unverifiable`) is neither: releasing it would claim a settlement nobody proved.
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
        termination = facts.get("termination") or self._termination_reason(facts)
        unresolved = [member["memberId"] for member in self.assignment["members"]
                      if member["memberId"] not in facts["released"]
                      and self._holds_a_dispatch(facts, member["memberId"])]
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
