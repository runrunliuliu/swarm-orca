"""The controller's folded state, receipt verification and slot-assignment helpers.

Split out of `controller.py` for #597 so the Run-owner program (`Controller`) reads as lifecycle
orchestration while the pure state/format logic lives here. Nothing here performs an RPC: `fold`
turns a `controller.jsonl` slot log back into facts, `launch_receipt` decides whether a
`worker-start` receipt proves the plan's launch pin, and `slot_assignment` builds the document the
scheduler writes before any controller terminal exists.

The moved names stay importable from `peer_swarm.controller` (re-exported there), so
`overview.py`, `supervisor.py`, `scheduler.py` and the tests keep using `controller_module.fold`,
`controller_module.SLOT_LOG` and `controller_module.INTENTS` unchanged.
"""

import json
from datetime import datetime, timezone
from pathlib import Path

from coordinator_io import canonical, digest

from .errors import Refusal

ASSIGNMENT_SCHEMA_VERSION = 1
SLOT_LOG = "controller.jsonl"
INTENTS = "intents.jsonl"

LAUNCH_CONFIRMED = "confirmed"
LAUNCH_UNPROVEN = "unproven"


class ControllerOwnerLost(Refusal):
    """The controller can no longer prove the identity its owner actions require."""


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
             "usage": {}, "released": {}, "releasedDispatch": {}, "releaseStamps": {},
             "generations": {}, "dispatchIndex": {}, "awaitingCapture": {},
             "frozenMembers": {},
             "unknown": [], "failed": [], "phase": "prepared",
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
            generation = details.get("generation") or 1
            facts["generations"][member] = generation
            facts["members"][member] = {
                "dispatchId": details.get("dispatchId"), "taskId": details.get("taskId"),
                "state": "started", "startedAt": record.get("observedAt"),
                "launch": details.get("launch"), "generation": generation,
            }
            dispatch_id = details.get("dispatchId")
            if dispatch_id:
                # dispatchId -> (memberId, generation): the index a late replayed worker_done
                # is checked against before it may count as the live generation's completion.
                facts["dispatchIndex"][dispatch_id] = {"memberId": member,
                                                       "generation": generation}
            awaiting = facts["awaitingCapture"].get(member)
            if awaiting and awaiting.get("generation") != generation:
                facts["awaitingCapture"].pop(member, None)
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
            # Only the member's *current* generation may complete it: a late replay of an older
            # generation's worker_done is a gap, never a kill of the live generation.
            generation = details.get("generation") or facts["generations"].get(member, 1)
            current = facts["generations"].get(member, 1)
            if generation != current:
                facts["gaps"].append({"code": "worker_done_stale_generation", "memberId": member,
                                      "generation": generation, "currentGeneration": current,
                                      "dispatchId": details.get("dispatchId"),
                                      "messageId": details.get("messageId")})
            else:
                facts["completed"][member] = {
                    "dispatchId": details.get("dispatchId"), "taskId": details.get("taskId"),
                    "outcome": details.get("outcome"), "messageId": details.get("messageId"),
                    "generation": generation,
                    "observedAt": record.get("observedAt"),
                }
        elif event == "worker_done_stale_generation" and member:
            # `_record_message` already classified this replay; fold keeps it visible as a
            # gap instead of dropping the journaled fact on the floor.
            facts["gaps"].append({"code": "worker_done_stale_generation",
                                  "memberId": member,
                                  "dispatchId": details.get("dispatchId"),
                                  "generation": details.get("generation")})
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
            dispatch_id = details.get("dispatchId")
            if dispatch_id:
                # Release truth is per Dispatch, not per member: a member that rotates
                # generations releases each generation's Dispatch separately, and the Run-end
                # release must still reach the *latest* one.
                facts["releasedDispatch"][dispatch_id] = member
        elif event == "generation_awaiting_capture" and member:
            facts["awaitingCapture"][member] = {
                "generation": details.get("generation"),
                "dispatchId": details.get("dispatchId"),
                "observedAt": record.get("observedAt")}
        elif event == "generation_released" and member:
            facts["members"].setdefault(member, {})["state"] = "released"
            stamp_key = (member, details.get("generation"))
            facts["releaseStamps"][stamp_key] = record.get("observedAt")
            facts["awaitingCapture"].pop(member, None)
        elif event == "generation_retired" and member:
            facts["members"].setdefault(member, {})["state"] = "done"
            facts["awaitingCapture"].pop(member, None)
        elif event == "generation_frozen" and member:
            facts["frozenMembers"][member] = {"generation": details.get("generation"),
                                              "reason": details.get("reason")}
            state = (facts["members"].get(member) or {}).get("state")
            if state in ("stopped", "released"):
                facts["members"][member]["state"] = "done"
            facts["awaitingCapture"].pop(member, None)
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
