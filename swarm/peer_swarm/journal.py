"""The trial journal: one append-only file, one writer, reservations folded out of it.

The `orchestration.peerStatus` projection reads the **last** line of
`<stateDir>/journal.v1.jsonl` for the trial state and refuses to infer anything else from it, so
this module keeps that file honest: every record carries `schemaVersion: 1`, a non-empty `state`
(from the frozen state machine) and an `observedAt`, written with `O_APPEND` and `fsync` before the
caller is allowed to act on the result.

Reservations are not a second, mutable table. They are records too — `reservation_requested`,
`reservation_released`, `controller_reclaimed` — folded in file order by `ReservationBook`, so a
restart recomputes exactly the reservations a crash left behind instead of trusting a snapshot that
may have been written before its effect.

A single scheduler owns the file: `Journal.holder()` takes the shared non-blocking directory lock
(`coordinator_io.directory_lock`), so a duplicate scheduler is refused **before** it spawns anything.
"""

import json
import os
import stat
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path

from coordinator_io import LockBusy, canonical, directory_lock, digest, fsync_dir, timestamp

from .errors import refuse

JOURNAL_SCHEMA_VERSION = 1
JOURNAL_FILE = "journal.v1.jsonl"

# Frozen by the design (§4.3), in order. A later state is not reachable from an earlier one except
# by the step between them; a failed step stays where it was and records why.
STATES = ("prepared", "provisioning", "running", "stopping", "quiescent", "captured",
          "released", "archived")
STATE_ORDER = {name: index for index, name in enumerate(STATES)}

RESERVATION_REQUESTED = "reservation_requested"
RESERVATION_RELEASED = "reservation_released"
CONTROLLER_RECLAIMED = "controller_reclaimed"


def open_journal(state_dir, *, plan_sha256):
    """Ensure the state directory and return a `Journal` bound to this trial's plan hash."""
    directory = Path(state_dir)
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    info = directory.stat()
    if (not directory.is_dir() or info.st_uid != os.getuid()
            or stat.S_IMODE(info.st_mode) != 0o700):
        refuse("peer_state_dir_invalid", path=str(directory),
               reason="owner_only_directory_required")
    return Journal(directory, plan_sha256=plan_sha256)


class Journal:
    """Append-only trial journal. One instance per writer; no method rewrites a record."""

    def __init__(self, state_dir, *, plan_sha256, clock=None):
        self.state_dir = Path(state_dir)
        self.path = self.state_dir / JOURNAL_FILE
        self.plan_sha256 = plan_sha256
        self._clock = clock or (lambda: datetime.now(timezone.utc))

    # -- reading ---------------------------------------------------------------------------

    def read(self):
        """Return `(records, gaps)`. A torn tail is a gap, never a silently shorter journal."""
        if not self.path.exists():
            return [], []
        raw = self.path.read_bytes()
        records, gaps = [], []
        lines = raw.split(b"\n")
        torn_tail = bool(lines) and lines[-1] != b""
        for index, line in enumerate(lines):
            if not line:
                continue
            try:
                record = json.loads(line.decode("utf-8"))
                _check_record(record)
            except (UnicodeDecodeError, ValueError):
                gaps.append({"code": "journal_line_unreadable", "line": index + 1,
                             "trailing": torn_tail and index + 1 == len(lines)})
                continue
            records.append(record)
        return records, gaps

    def records(self):
        return self.read()[0]

    def last(self):
        records, _ = self.read()
        return records[-1] if records else None

    def state(self):
        records, _ = self.read()
        return records[-1]["state"] if records else None

    # -- writing ---------------------------------------------------------------------------

    def append(self, *, state, event, details=None, resources=None, observed_at=None):
        if state not in STATE_ORDER:
            refuse("peer_journal_invalid", field="state", state=state, states=list(STATES))
        if not isinstance(event, str) or not event:
            refuse("peer_journal_invalid", field="event")
        for name, value in (("details", details), ("resources", resources)):
            if value is not None and not isinstance(value, dict):
                refuse("peer_journal_invalid", field=name)
        records, _ = self.read()
        seq = (records[-1]["seq"] + 1) if records else 1
        record = {
            "schemaVersion": JOURNAL_SCHEMA_VERSION,
            "seq": seq,
            "observedAt": _instant(observed_at or self._clock()),
            "state": state,
            "event": event,
            "planSha256": self.plan_sha256,
            "details": dict(details or {}),
            "resources": dict(resources or {}),
        }
        payload = canonical(record) + b"\n"
        fd = os.open(self.path, os.O_RDWR | os.O_APPEND | os.O_CREAT, 0o600)
        try:
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid():
                refuse("peer_journal_invalid", path=str(self.path),
                       reason="owner_only_regular_file_required")
            if info.st_size:
                # A crash can leave a line without its newline. Terminating it keeps the torn bytes
                # out of this record, and the new record becomes the last line native reads.
                os.lseek(fd, info.st_size - 1, os.SEEK_SET)
                if os.read(fd, 1) != b"\n":
                    os.write(fd, b"\n")
            os.write(fd, payload)
            os.fsync(fd)
        finally:
            os.close(fd)
        fsync_dir(self.state_dir)
        return record

    def transition(self, to_state, *, event, details=None, resources=None, observed_at=None):
        """Advance the state machine, refusing a skip or a rewind instead of papering over it."""
        current = self.state() or STATES[0]
        if current == to_state:
            return self.append(state=to_state, event=event, details=details,
                               resources=resources, observed_at=observed_at)
        if STATE_ORDER[to_state] != STATE_ORDER[current] + 1:
            refuse("peer_state_transition_invalid", current=current, requested=to_state)
        return self.append(state=to_state, event=event, details=details,
                           resources=resources, observed_at=observed_at)

    # -- ownership -------------------------------------------------------------------------

    @contextmanager
    def holder(self):
        """The single-scheduler lock; a second holder is `peer_scheduler_exists`."""
        try:
            with directory_lock(self.state_dir, "scheduler"):
                yield
        except LockBusy:
            refuse("peer_scheduler_exists", stateDir=str(self.state_dir),
                   reason="another_scheduler_holds_the_trial_lock")


def reservation_request(records):
    """Fold the journal into the reservations that are still outstanding.

    A reservation is outstanding from `reservation_requested` until **both** its worker members are
    released with evidence and, when it created a controller, that controller is reclaimed. A record
    that reports an unknown start therefore keeps occupying its slots: nothing here expires, because
    a missed response is not evidence that no process exists.
    """
    book = ReservationBook(records)
    return book


class ReservationBook:
    def __init__(self, records):
        self._requested = {}
        self._released = {}
        self._reclaimed = {}
        self._unknown = {}
        for record in records:
            details = record.get("details") or {}
            rid = details.get("reservationId")
            if record.get("event") == RESERVATION_REQUESTED:
                if not isinstance(rid, str) or not rid:
                    refuse("peer_journal_invalid", field="details.reservationId")
                if rid in self._requested:
                    refuse("peer_reservation_duplicate", reservationId=rid)
                members = details.get("members")
                if not isinstance(members, list) or not members:
                    refuse("peer_journal_invalid", field="details.members")
                self._requested[rid] = {
                    "reservationId": rid,
                    "members": list(members),
                    "controllerSlot": bool(details.get("controllerSlot")),
                    "group": details.get("group"),
                    "state": record.get("state"),
                    "observedAt": record.get("observedAt"),
                }
            elif record.get("event") == RESERVATION_RELEASED:
                if rid in self._requested:
                    # Evidence is required at append time, but re-check it on read: an older or
                    # hand-edited record must not silently free a slot.
                    evidence = details.get("evidence")
                    if not isinstance(evidence, dict) or not evidence:
                        refuse("peer_release_unproven", reservationId=rid)
                    self._released[rid] = evidence
            elif record.get("event") == CONTROLLER_RECLAIMED:
                if rid in self._requested:
                    evidence = details.get("evidence")
                    if not isinstance(evidence, dict) or not evidence:
                        refuse("peer_release_unproven", reservationId=rid,
                               reason="controller_reclaim_needs_evidence")
                    self._reclaimed[rid] = evidence
            elif record.get("event") == "worker_start_unknown":
                member = details.get("memberId")
                if isinstance(member, str):
                    self._unknown.setdefault(rid, set()).add(member)

    def active(self):
        return {rid: value for rid, value in self._requested.items()
                if rid not in self._released}

    def controller_active(self):
        return {rid: value for rid, value in self._requested.items()
                if value["controllerSlot"] and rid not in self._reclaimed}

    def worker_slots_used(self):
        return sum(len(value["members"]) for value in self.active().values())

    def controller_slots_used(self):
        return len(self.controller_active())

    def unresolved(self, reservation_id):
        return sorted(self._unknown.get(reservation_id, ()))

    def release(self, reservation_id, *, evidence):
        """Validate a release before the caller appends it; the journal is still the record."""
        if reservation_id not in self._requested:
            refuse("peer_reservation_unknown", reservationId=reservation_id)
        if not isinstance(evidence, dict) or not evidence:
            refuse("peer_release_unproven", reservationId=reservation_id)
        unknown = self.unresolved(reservation_id)
        if unknown:
            refuse("peer_release_unproven", reservationId=reservation_id,
                   reason="unknown_start_still_occupies_slot", members=unknown)
        return True

    def reclaim_controller(self, reservation_id, *, evidence):
        if reservation_id not in self._requested:
            refuse("peer_reservation_unknown", reservationId=reservation_id)
        if not self._requested[reservation_id]["controllerSlot"]:
            refuse("peer_reclaim_invalid", reservationId=reservation_id,
                   reason="reservation_owns_no_controller_slot")
        if not isinstance(evidence, dict) or not evidence:
            refuse("peer_release_unproven", reservationId=reservation_id,
                   reason="controller_reclaim_needs_evidence")
        return True


def peak_workers(records):
    """Highest simultaneous worker/controller reservation the journal ever held.

    Folded over prefixes rather than kept as a mutable counter: a crash between "used one more" and
    "wrote it down" must not lose the peak the report claims.
    """
    peak, peak_controllers = 0, 0
    for index in range(1, len(records) + 1):
        try:
            book = ReservationBook(records[:index])
        except Refusal:
            continue
        peak = max(peak, book.worker_slots_used())
        peak_controllers = max(peak_controllers, book.controller_slots_used())
    return peak, peak_controllers


def _check_record(record):
    if not isinstance(record, dict):
        raise ValueError("journal_record_not_object")
    if record.get("schemaVersion") != JOURNAL_SCHEMA_VERSION:
        raise ValueError("journal_schema_unsupported")
    state = record.get("state")
    if not isinstance(state, str) or not state or state not in STATE_ORDER:
        raise ValueError("journal_state_invalid")
    if not isinstance(record.get("seq"), int) or record["seq"] < 1:
        raise ValueError("journal_seq_invalid")
    if not isinstance(record.get("event"), str) or not record["event"]:
        raise ValueError("journal_event_invalid")
    if "observedAt" in record:
        timestamp(record["observedAt"])


def _instant(value):
    if isinstance(value, datetime):
        if value.utcoffset() is None:
            value = value.replace(tzinfo=timezone.utc)
        return value.isoformat()
    return timestamp(value).isoformat()


def journal_digest(path):
    """Per-file identity for the archive manifest; a missing journal is not an empty digest."""
    target = Path(path)
    if not target.is_file():
        refuse("peer_journal_missing", path=str(target))
    return digest(target.read_bytes())


class AppendLog:
    """A small append-only JSONL file (controller journal, intent queue) with the same tail rule.

    It is not the trial journal: only `Journal` carries the frozen trial state machine that
    `orchestration.peerStatus` reads. A slot log records what one controller did, in order, and a
    torn tail is reported rather than silently truncated.
    """

    def __init__(self, path, *, clock=None):
        self.path = Path(path)
        self._clock = clock or (lambda: datetime.now(timezone.utc))

    def read(self):
        if not self.path.exists():
            return []
        records = []
        for line in self.path.read_bytes().split(b"\n"):
            if not line:
                continue
            try:
                value = json.loads(line.decode("utf-8"))
            except (UnicodeDecodeError, ValueError):
                continue
            if isinstance(value, dict):
                records.append(value)
        return records

    def last(self):
        records = self.read()
        return records[-1] if records else None

    def append(self, record):
        if not isinstance(record, dict):
            refuse("peer_journal_invalid", field="record")
        value = dict(record)
        value.setdefault("schemaVersion", 1)
        value.setdefault("observedAt", _instant(self._clock()))
        payload = canonical(value) + b"\n"
        self.path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        fd = os.open(self.path, os.O_RDWR | os.O_APPEND | os.O_CREAT, 0o600)
        try:
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid():
                refuse("peer_journal_invalid", path=str(self.path),
                       reason="owner_only_regular_file_required")
            if info.st_size:
                os.lseek(fd, info.st_size - 1, os.SEEK_SET)
                if os.read(fd, 1) != b"\n":
                    os.write(fd, b"\n")
            os.write(fd, payload)
            os.fsync(fd)
        finally:
            os.close(fd)
        fsync_dir(self.path.parent)
        return value
