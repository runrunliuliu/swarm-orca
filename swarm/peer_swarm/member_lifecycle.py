"""One member's one-time lifecycle RPCs: start (+ receipt verification), stop and release.

Extracted from `Controller` for #597 so the per-member unit is one object a later
`(memberId, generation)` rotation can extend, instead of threading more state through the Run
owner. Roster decisions stay in the controller: it owns the per-member loop, `_abort_remaining`,
launch-skew and the `start_aborted` record; this unit only performs the RPC and journals what that
member's own answer was, returning an outcome the controller acts on.

Usage capture is deliberately **not** here. It is scheduler-owned, not Run-owner-owned: the
scheduler's capture step calls `usage.capture_pre_release` *before* it writes the release intent
(usage-before-release, M0 §7.2), and the controller releases only after that intent appears. Putting
a usage call in this unit would move it inside the Run owner and break that ordering.
"""

from dataclasses import dataclass

from .controller_state import ControllerOwnerLost, LAUNCH_CONFIRMED, launch_receipt
from .errors import Refusal
from .native import NativeOutcomeUnknown, OWNER_LOSS_CODES

SETTLED_STOP = ("stopped", "succeeded", "failed")
RELEASED = ("released", "already_released")

STARTED = "started"
ABORTED = "aborted"


@dataclass(frozen=True)
class StartOutcome:
    """What one `worker-start` produced, for the controller's roster decision.

    `status` is `started` or `aborted`; `reason` is the roster abort reason when aborted
    (`unknown_start` / `explicit_failure` / `not_ready` / `launch_unproven`); `dispatch_id` is set
    only on a proven start (the controller collects those for the launch-skew check).
    """

    status: str
    reason: str = None
    dispatch_id: str = None


class MemberLifecycle:
    def __init__(self, *, native, record, intents):
        self._native = native
        self._record = record
        self._intents = intents

    def start(self, *, member, run_id, prompt, launch, trial_id, generation=None):
        """Dispatch one member and verify the launch receipt; journal the member-level outcome.

        `generation` is the rolling-generation number this Dispatch belongs to; `None` keeps the
        v1 journals byte-identical (the field is simply absent).
        """
        member_id = member["memberId"]
        generation_field = {"generation": generation} if generation is not None else {}
        try:
            # Dispatch on the assignment's selector, not the bare path: a peer trial's worktrees are
            # worktrees of the baseline repo, so several registrations scan the same path and a plain
            # path is `selector_ambiguous` while `path:` resolves to the owning worktree.
            result = self._native.worker_start(
                prompt=prompt, worktree=member.get("selector") or member["worktree"],
                agent=launch["agent"], model=launch.get("model"),
                effort=launch.get("effort"),
                backend_variant=launch.get("backendVariant"),
                run=run_id, member=member_id,
                title="%s/%s" % (trial_id, member_id))
        except NativeOutcomeUnknown as unknown:
            self._record("worker_start_unknown", memberId=member_id, reason=unknown.code,
                         details=unknown.details, launch=launch_receipt(launch, None))
            return StartOutcome(ABORTED, "unknown_start")
        except Refusal as refusal:
            if refusal.code in OWNER_LOSS_CODES:
                raise ControllerOwnerLost(refusal.code, **refusal.details)
            self._record("worker_start_failed", memberId=member_id, error=refusal.code,
                         details=refusal.details, launch=launch_receipt(launch, None))
            return StartOutcome(ABORTED, "explicit_failure")
        receipt = launch_receipt(launch, result)
        state = result.get("state")
        if state != "ready":
            # The receipt travels even here: a non-ready answer can still say which launch the
            # runtime applied, and the Dispatch id is what the operator path reconciles.
            self._record("worker_start_failed", memberId=member_id, error=state or "unknown",
                         lastError=result.get("lastError"),
                         dispatchId=result.get("dispatchId"),
                         taskId=result.get("taskId"), launch=receipt)
            return StartOutcome(ABORTED, "not_ready")
        self._record("worker_started", memberId=member_id,
                     dispatchId=result.get("dispatchId"),
                     taskId=result.get("taskId"), launch=receipt, **generation_field)
        if receipt["verdict"] != LAUNCH_CONFIRMED:
            # The Worker exists (`ready`), so the dispatch is kept and settled through the normal
            # cutoff → stop → release path. What is refused is the *claim* that the plan's pin was
            # applied: the group stops rather than continuing on an unproven launch. Cutting this
            # member off now goes through the normal cutoff path (revoke → stop → release); recording
            # `cutoff` here instead would make `_watch` skip the member it believes is being stopped.
            self._record("launch_unproven", memberId=member_id, detail=receipt["detail"],
                         dispatchId=result.get("dispatchId"),
                         effective=receipt["effective"])
            self._intents.append({"intent": "cutoff", "reason": "launch_unproven",
                                  "memberId": member_id, "schemaVersion": 1})
            return StartOutcome(ABORTED, "launch_unproven")
        return StartOutcome(STARTED, dispatch_id=result.get("dispatchId"))

    def stop(self, member_id, dispatch_id, reason):
        """Stop one member's Dispatch and journal only a *settled* stop."""
        if not dispatch_id:
            return None
        try:
            receipt = self._native.worker_stop(dispatch_id)
        except NativeOutcomeUnknown as unknown:
            self._record("worker_stop_unknown", memberId=member_id, dispatchId=dispatch_id,
                         reason=unknown.code)
            return None
        except Refusal as refusal:
            if refusal.code in OWNER_LOSS_CODES:
                raise ControllerOwnerLost(refusal.code, **refusal.details)
            self._record("worker_stop_unknown", memberId=member_id, dispatchId=dispatch_id,
                         reason=refusal.code)
            return None
        settled = (receipt.get("state") in SETTLED_STOP
                   and not receipt.get("lastError"))
        if not settled:
            self._record("worker_stop_unknown", memberId=member_id, dispatchId=dispatch_id,
                         reason=receipt.get("lastError") or receipt.get("state"))
            return None
        self._record("worker_stopped", memberId=member_id, dispatchId=dispatch_id,
                     state=receipt.get("state"), settled=True,
                     processAction=receipt.get("processAction"))
        return receipt

    def release(self, member_id, dispatch_id):
        """Release one member's Dispatch and journal whether it was actually released."""
        try:
            receipt = self._native.worker_release(dispatch_id)
        except (NativeOutcomeUnknown, Refusal) as error:
            self._record("worker_release_unknown", memberId=member_id,
                         dispatchId=dispatch_id, reason=getattr(error, "code", "error"))
            return None
        state_name = receipt.get("state")
        if state_name in RELEASED:
            self._record("worker_released", memberId=member_id, dispatchId=dispatch_id,
                         state=state_name)
            return receipt
        self._record("worker_release_unknown", memberId=member_id,
                     dispatchId=dispatch_id, reason=state_name,
                     detail=receipt.get("reason") or receipt.get("lastError"))
        return None
