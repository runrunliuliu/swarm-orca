"""Wire one controller program into one native controller terminal, and read its slot log.

The frozen controller CLI (`terminal create --controller --command <abs>`) takes a program path,
not arguments, so the scheduler writes a tiny wrapper per slot whose `exec` line carries the slot
assignment path. Everything the wrapper names is derived from the trial state directory; no
caller-supplied string is interpolated into a shell.

This module is the seam the scheduler tests replace: `start`, `observe`, `request_cutoff`,
`request_release`, `reclaim`. The real implementation calls the version-matched CLI; a fake one
answers with the same shapes.
"""

import json
import os
import shlex
import sys
from datetime import datetime, timezone
from pathlib import Path

from coordinator_io import canonical, digest

from . import controller as controller_module
from .errors import refuse
from .journal import AppendLog
from .native import NativeOutcomeUnknown

CONTROLLER_ENTRY = Path(__file__).resolve().parent.parent / "peer_controller.py"


class TerminalSupervisor:
    def __init__(self, native, *, state_dir, python=None, entry=None, clock=None):
        self.native = native
        self.state_dir = Path(state_dir)
        self.python = python or sys.executable
        self.entry = Path(entry or CONTROLLER_ENTRY)
        self._clock = clock or (lambda: datetime.now(timezone.utc))
        self._terminals = {}

    def wrapper_for(self, slot_id):
        return self.state_dir / "slots" / slot_id / "run-controller.sh"

    def write_wrapper(self, slot_id, assignment_path):
        """Write the executable `--command` target; deterministic bytes for a stable digest."""
        wrapper = self.wrapper_for(slot_id)
        wrapper.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        command = "%s %s --assignment %s" % (
            shlex.quote(str(self.python)), shlex.quote(str(self.entry)),
            shlex.quote(str(assignment_path)))
        payload = ("#!/bin/sh\nset -eu\nexec %s\n" % command).encode("utf-8")
        if wrapper.exists():
            if wrapper.read_bytes() != payload:
                refuse("peer_controller_wrapper_changed", path=str(wrapper))
            return wrapper
        fd = os.open(wrapper, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o700)
        try:
            os.write(fd, payload)
            os.fsync(fd)
        finally:
            os.close(fd)
        return wrapper

    def start(self, *, assignment, assignment_path, worktree_selector, title):
        wrapper = self.write_wrapper(assignment["slotId"], assignment_path)
        result = self.native.terminal_create_controller(
            command=str(wrapper), title=title, worktree=worktree_selector)
        terminal = (result or {}).get("terminal") or {}
        handle = terminal.get("handle")
        if not handle:
            # The native call may have created a terminal without returning a handle. A plain
            # refusal would tell the scheduler no terminal exists and release the reservation while
            # a controller could still be alive.
            raise NativeOutcomeUnknown("peer_controller_start_unknown",
                                       slotId=assignment["slotId"],
                                       reason="no_terminal_handle")
        self._terminals[assignment["slotId"]] = handle
        return {"terminal": handle, "wrapper": str(wrapper),
                "wrapperSha256": digest(wrapper.read_bytes()),
                "startedAt": self._clock().isoformat()}

    def observe(self, slot_id):
        slot_dir = self.state_dir / "slots" / slot_id
        log = AppendLog(slot_dir / controller_module.SLOT_LOG)
        records = log.read()
        facts = controller_module.fold(records)
        facts["records"] = len(records)
        return facts

    def request_cutoff(self, slot_id, *, reason, member_id=None):
        slot_dir = self.state_dir / "slots" / slot_id
        log = AppendLog(slot_dir / controller_module.INTENTS)
        return log.append({"intent": "cutoff", "reason": reason, "memberId": member_id,
                           "schemaVersion": 1})

    def request_release(self, slot_id):
        slot_dir = self.state_dir / "slots" / slot_id
        log = AppendLog(slot_dir / controller_module.INTENTS)
        return log.append({"intent": "release", "schemaVersion": 1})

    def request_respawn(self, slot_id, *, member_id, generation):
        """Tell the controller one member's captured generation may be released and respawned."""
        slot_dir = self.state_dir / "slots" / slot_id
        log = AppendLog(slot_dir / controller_module.INTENTS)
        return log.append({"intent": "generation_release_and_respawn",
                           "memberId": member_id, "generation": generation,
                           "schemaVersion": 1})

    def request_rotate(self, slot_id, *, member_id, generation, reason):
        """Rotate one member's live generation early (e.g. `silence_timeout`).

        Unlike `request_cutoff` this is a rotation stop, not a retirement: the controller
        settles the Dispatch, the scheduler captures it, and the member respawns as
        `generation + 1` in the same worktree. The intent names its generation so a stale
        copy can never stop a newer one.
        """
        slot_dir = self.state_dir / "slots" / slot_id
        log = AppendLog(slot_dir / controller_module.INTENTS)
        return log.append({"intent": "generation_rotate", "memberId": member_id,
                           "generation": generation, "reason": reason,
                           "schemaVersion": 1})

    def request_freeze(self, slot_id, *, member_id, generation, reason):
        """Freeze one member's rotation: its settled Dispatch is never respawned."""
        slot_dir = self.state_dir / "slots" / slot_id
        log = AppendLog(slot_dir / controller_module.INTENTS)
        return log.append({"intent": "generation_freeze", "memberId": member_id,
                           "generation": generation, "reason": reason,
                           "schemaVersion": 1})

    def reclaim(self, slot_id, *, terminal=None):
        """Close the controller terminal and require positive exit evidence."""
        handle = terminal or self._terminals.get(slot_id)
        if handle is None:
            refuse("peer_controller_reclaim_unknown", slotId=slot_id,
                   reason="no_terminal_recorded_for_this_process")
        receipt = self.native.terminal_close(handle)
        if not (receipt or {}).get("ptyKilled"):
            refuse("peer_controller_reclaim_unproven", slotId=slot_id,
                   verdict=(receipt or {}).get("ptyStopVerdict"),
                   reason=(receipt or {}).get("ptyStopReason"))
        return {"terminal": handle, "ptyKilled": True,
                "observedAt": self._clock().isoformat()}


def assignment_target(assignment):
    return Path(assignment["slotDir"]) / "assignment.v1.json"


def write_assignment(assignment):
    target = assignment_target(assignment)
    target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    if target.exists():
        if canonical(_read(target)) != canonical(assignment):
            refuse("peer_assignment_conflict", path=str(target))
        return target
    fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        os.write(fd, canonical(assignment) + b"\n")
        os.fsync(fd)
    finally:
        os.close(fd)
    return target


def _read(target):
    return json.loads(Path(target).read_text(encoding="utf-8"))
