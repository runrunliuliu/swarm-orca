"""The trial's terminal pipeline: quiescence → capture → release → freeze → archive.

Split out of `scheduler.py` for #597 so the long-running schedule loop reads as scheduling while the
end-of-trial orchestration is one module a later `integrator.py` (M3) or governance hook (M4) can
extend without editing the poll loop. Everything here runs against a `Scheduler` instance passed as
`owner`; it is the same code that used to be method bodies, with `self` renamed, so the journal
events, ordering facts and gap codes are unchanged.

`capture_slot` is also reused by the per-wave teardown (`teardown_slot`) during scheduling, so the
wave and the trial close out through one capture path. Freezing happens once, at `archive`, after the
summary is written into the capture.
"""

import json

from coordinator_io import digest, replace_json

from . import archive as archive_module
from . import capture as capture_module
from . import summary as summary_module
from . import usage as usage_module
from .journal import CONTROLLER_RECLAIMED, RESERVATION_RELEASED, ReservationBook

# Where the archive step's frozen capture lives, relative to the trial state directory. It is a
# durable artifact, not scratch: a retry verifies and reuses it rather than re-reading the capture.
FREEZE_DIR = "freeze.v1"


def capture_slot(owner, journal, slot, observation=None):
    if slot["slotId"] in owner._captures:
        return owner._captures[slot["slotId"]]
    directory = owner.state_dir / "captures" / slot["slotId"]
    row_path = directory / "capture-row.json"
    if row_path.is_file():
        row = json.loads(row_path.read_text(encoding="utf-8"))
        owner._captures[slot["slotId"]] = row
        return row
    # `worker_usage_preserve.py` requires its output directory to exist before it runs; the
    # bundle writer would create it only later, so create it here first.
    usage_dir = directory / "usage"
    usage_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    observation = observation or owner.supervisor.observe(slot["slotId"])
    assignment = owner._assignment(slot)
    files = {}
    usage_rows = {}
    members = []
    for member in assignment["members"]:
        member_id = member["memberId"]
        dispatch = (observation.get("members") or {}).get(member_id) or {}
        evidence, gap = capture_module.call_bounded(
            lambda member=member: capture_module.git_evidence(member["worktree"]),
            owner.capture_timeout)
        if gap is not None:
            owner.gaps.append(dict(gap, code="code_capture_failed", memberId=member_id))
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
            config=owner.usage_config, timeout=owner.capture_timeout)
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
    if owner.plan["board"]["enabled"] and observation.get("runId"):
        board = capture_module.board_export(owner.native, observation["runId"],
                                            timeout=owner.capture_timeout)
        files["board/export.json"] = capture_module.json_bytes(board)
        for gap in board["gaps"]:
            owner.gaps.append(dict(gap, slotId=slot["slotId"]))
    manifest = capture_module.write_bundle(directory, files)
    row = {"slot": slot, "manifest": manifest,
           "manifestSha256": digest(capture_module.json_bytes(manifest)),
           "members": members, "usage": usage_rows, "board": board,
           "directory": str(directory)}
    replace_json(row_path, row)
    owner._captures[slot["slotId"]] = row
    return row


def await_release(owner, slot):
    deadline = owner._clock() + owner._grace_window()
    while True:
        # Ask once before checking the clock: a zero grace window still means "ask now", not
        # "give up without looking".
        observation = owner.supervisor.observe(slot["slotId"])
        if observation.get("phase") == "released":
            return observation, None
        if observation.get("phase") == "unresolved":
            # A terminal observation is not a release: the controller could not prove it, so the
            # reservation is kept and the group is recorded as unresolved, never as archived.
            return observation, {"code": "release_unproven",
                                 "detail": "the controller reported the group unresolved"}
        if owner._clock() >= deadline:
            return None, {"code": "release_unproven",
                          "detail": "the controller did not report a release inside "
                                    "the grace window"}
        owner._sleep(owner.poll_seconds)


def release_reservation(owner, journal, slot_id, *, evidence):
    ReservationBook(journal.records()).release(slot_id, evidence=evidence)
    journal.append(state=journal.state(), event=RESERVATION_RELEASED,
                   details={"reservationId": slot_id, "evidence": evidence})


def teardown_slot(owner, journal, slot, observation):
    capture = capture_slot(owner, journal, slot, observation)
    owner.supervisor.request_release(slot["slotId"])
    released, gap = await_release(owner, slot)
    if gap is not None:
        # `await_release` already waited the full grace window. The group is done for
        # scheduling purposes, its evidence stays a gap, and its reservation is kept: an
        # unverifiable owner still occupies its slot.
        owner.gaps.append(dict(gap, slotId=slot["slotId"]))
        journal.append(state="running", event="release_incomplete",
                       details={"slotId": slot["slotId"], "reason": gap["code"]})
        journal.append(state="running", event="group_torn_down",
                       details={"slotId": slot["slotId"], "reason": "unresolved"})
        return
    terminal = owner._terminal_handles.get(slot["slotId"])
    reclaim, gap = capture_module.call_bounded(
        lambda: owner.supervisor.reclaim(slot["slotId"], terminal=terminal),
        owner.capture_timeout)
    if gap is not None or reclaim is None:
        gap = dict(gap or {"code": "controller_reclaim_failed"})
        owner.gaps.append(dict(gap, slotId=slot["slotId"]))
        # Name the native verdict: a generic "unproven" hides whether the terminal was live,
        # unverifiable or never addressed, and the loop below retries on that same answer.
        journal.append(state="running", event="release_incomplete",
                       details={"slotId": slot["slotId"],
                                "reason": gap.get("code") or "controller_reclaim_unproven",
                                "detail": gap.get("detail") or gap.get("verdict")})
        return
    journal.append(state="running", event=CONTROLLER_RECLAIMED,
                   details={"reservationId": slot["slotId"], "evidence": reclaim})
    release_reservation(owner, journal, slot["slotId"], evidence={
        "capture": capture["manifestSha256"],
        "released": sorted((released or {}).get("released") or {}),
        "controllerReclaimed": reclaim.get("ptyKilled") is True,
    })
    journal.append(state="running", event="group_torn_down",
                   details={"slotId": slot["slotId"]})


def capture(owner, journal):
    """State-level transition; every wave's capture already happened during scheduling."""
    started = owner._started_slots(journal)
    for slot in owner._slots(journal):
        if started.get(slot["slotId"]) in (None, "skipped"):
            continue
        if slot["slotId"] not in owner._captures:
            capture_slot(owner, journal, slot)
    owner._capture_evaluator(journal)
    journal.transition("captured", event="capture_complete",
                       details={"captures": {slot: row["manifestSha256"]
                                             for slot, row in owner._captures.items()}})


def quiesce(owner, journal):
    if journal.state() == "running":
        journal.transition("stopping", event="trial_stopping",
                           details={"reason": "schedule_complete"})
    if journal.state() == "stopping":
        unresolved = [slot["slotId"] for slot in owner._slots(journal)
                      if owner._started_slots(journal).get(slot["slotId"])
                      not in (None, "skipped")
                      and slot["slotId"] not in owner._torn_down(journal)]
        if unresolved:
            owner.gaps.append({"code": "quiescence_unproven", "slots": sorted(unresolved)})
            journal.append(state="stopping", event="quiescence_unproven",
                           details={"slots": sorted(unresolved)})
        # Acceptance is over (every slot that could submit has been stopped and released), so
        # this is the point where the queue is drained: bounded by `evaluatorDrainMs`, and
        # before the capture that archives the results.
        owner._drain_evaluator(journal, "quiesce")
        # With `integration.enabled` the integrator queue drains here too, before
        # `quiescent` is claimed: a drain that cannot prove itself (a tick still live past
        # its bound, or a queue that stays pending) keeps the trial in `stopping`, so no
        # capture, release or archive step can run while merge evidence may still move.
        if not owner._drain_integration(journal):
            journal.append(state="stopping", event="quiescence_unproven",
                           details={"reason": "integrator_drain_incomplete"})
            return
        journal.transition("quiescent", event="quiescent",
                           details={"gapCount": len(owner.gaps)})


def release(owner, journal):
    """Nothing normally remains; a restart can still find a capture without a release."""
    started = owner._started_slots(journal)
    torn = owner._torn_down(journal)
    failures = []
    for slot in owner._slots(journal):
        if started.get(slot["slotId"]) in (None, "skipped"):
            continue
        if slot["slotId"] in torn:
            continue
        owner.supervisor.request_release(slot["slotId"])
        observation, gap = await_release(owner, slot)
        if gap is not None:
            failures.append(slot["slotId"])
            owner.gaps.append(dict(gap, slotId=slot["slotId"]))
            continue
        terminal = owner._terminal_handles.get(slot["slotId"])
        reclaim, gap = capture_module.call_bounded(
            lambda slot=slot, terminal=terminal: owner.supervisor.reclaim(
                slot["slotId"], terminal=terminal), owner.capture_timeout)
        if gap is not None or reclaim is None:
            failures.append(slot["slotId"])
            owner.gaps.append(dict(gap or {"code": "controller_reclaim_failed"},
                                   slotId=slot["slotId"]))
            continue
        journal.append(state="captured", event=CONTROLLER_RECLAIMED,
                       details={"reservationId": slot["slotId"], "evidence": reclaim})
        release_reservation(owner, journal, slot["slotId"], evidence={
            "released": sorted((observation or {}).get("released") or {}),
            "controllerReclaimed": reclaim.get("ptyKilled") is True})
    if failures:
        journal.append(state="captured", event="release_incomplete",
                       details={"slots": failures})
        return
    journal.transition("released", event="release_complete",
                       details={"gapCount": len(owner.gaps)})


def archive(owner, journal):
    capture_dir = owner.state_dir / "captures"
    capture_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    active = sorted(ReservationBook(journal.records()).active())
    if active:
        # Copying evidence is fine, but calling the trial archived while a controller or its
        # Workers may still exist would be a completion claim this Runner cannot make.
        owner.gaps.append({"code": "unreleased_reservation", "slots": active})
    frozen_dir = owner.state_dir / FREEZE_DIR
    if not archive_module.has_freeze(frozen_dir):
        # Only the *first* attempt writes the summary into the capture. A summary left by an
        # earlier process is kept byte for byte: those bytes are evidence, and regenerating it
        # would turn "archive the attempt that ran" into "archive a document written later".
        summary_path = capture_dir / "trial-summary.json"
        if not summary_path.is_file():
            summary_module.write(summary_path, owner._summary_document(journal))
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
            owner.gaps.append({"code": "capture_changed_after_freeze",
                               "paths": changed.get("paths")[:8],
                               "reason": changed.get("reason")})
            journal.append(state="released", event="capture_changed_after_freeze",
                           details={"state": freeze["state"],
                                    "paths": changed.get("paths")[:8],
                                    "reason": changed.get("reason")})
        receipt = archive_module.archive_capture(
            owner.archive_dir, trial_id=owner.plan["trialId"],
            title="peer trial %s" % owner.plan["trialId"], files=freeze["files"])
    except (ValueError, OSError) as error:  # Refusal, delivery_archive ValueError, disk I/O
        code = getattr(error, "code", None) or str(error)
        owner._last_archive = {"state": "failed", "detail": code}
        owner.gaps.append({"code": "archive_failed", "detail": code})
        journal.append(state="released", event="archive_failed", details={"code": code})
        return
    owner._last_archive = {"state": receipt["state"], "path": receipt["path"],
                           "name": receipt["name"], "retry": receipt.get("retry")}
    if active:
        journal.append(state="released", event="archive_held_unreleased",
                       details={"slots": active, "archive": owner._last_archive})
        return
    journal.transition("archived", event="archived", details=owner._last_archive)
