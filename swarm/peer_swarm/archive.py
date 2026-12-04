"""The issue-less (and issue-backed) archive adapter for one Peer trial.

M0 §7.1 froze one append-only index with a `trial` key, the name `trial-<trial-id>-<slug>`, a
`null` issue instead of a fabricated number, and a retry that uses the same capture and the same
directory. This module is that adapter:

* an issue-backed trial still goes through the same `delivery_archive.create` with real inputs;
* a re-run of the archive step reads the existing directory's manifest and **only** reuses it when
  the files are byte-identical to this capture — otherwise it refuses rather than opening a second
  directory that would look like a second attempt;
* read-back is a read plus a recomputation. No global `sync` is placed in front of it: on an NFS4
  workspace that call can hang, so the verification must not depend on it.

Why the capture is frozen before it is archived: the file set and every digest used to come from
two different reads of the live capture directory (one when it was listed and hashed, one when
`create` copied it). A capture file that was still being written — a Board export finishing, a
usage receipt landing — fell inside that window and the finished archive described a different file
set than the one that had been verified, which surfaced as `archive_manifest_mismatch` on a trial
whose evidence was in fact fine. `freeze_capture` takes **one** listing and **one** read per file
into a private snapshot, and the manifest, the read-back and any retry describe that snapshot; the
live directory is not visited again. A file that never settles is refused by name
(`peer_capture_changed`) before an archive directory exists, instead of a half-copied one being
detected afterwards.
"""

import json
import os
import shutil
import stat
import tempfile
import time
from contextlib import contextmanager
from pathlib import Path

from coordinator_io import digest, read_bytes as verified_read
from delivery_archive import (
    ARCHIVED, MANIFEST, create, declare_none as _declare_none, lookup as _lookup,
    name_for as delivery_name_for, name_for_trial)

from .errors import Refusal, refuse

MAX_CAPTURE_FILES = 4096

# A file whose identity moves while it is being read is re-read a bounded number of times. The
# bound matters more than its value: a capture that never settles is a named refusal, never a wait
# without end.
FREEZE_ATTEMPTS = 4
FREEZE_PAUSE_SECONDS = 0.05


def _capture_files(directory):
    root = Path(directory)
    if not root.is_dir():
        refuse("peer_capture_missing", path=str(root))
    files = []
    for target in sorted(root.rglob("*")):
        if target.is_dir():
            continue
        if target.is_symlink() or not target.is_file():
            refuse("peer_capture_invalid", path=str(target), reason="regular_file_required")
        relative = target.relative_to(root).as_posix()
        files.append({"source": str(target), "target": "capture/" + relative})
        if len(files) > MAX_CAPTURE_FILES:
            refuse("peer_capture_invalid", reason="file_count_bound", limit=MAX_CAPTURE_FILES)
    if not files:
        refuse("peer_capture_missing", reason="empty_capture", path=str(root))
    return files


def _identity(target):
    """The kernel identity of one capture file, refusing anything but a regular file."""
    info = os.lstat(target)
    if not stat.S_ISREG(info.st_mode):
        refuse("peer_capture_invalid", path=str(target), reason="regular_file_required")
    return (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns)


def _settled(target, read):
    """One file's bytes, accepted only when the same identity brackets the read.

    This is the same limitation `coordinator_io.file_ref` documents: timestamps are quantized, so
    two writes inside one tick can leave an identical identity. It is a bound on the *evidence*
    (a torn export is not archived as if it were final), not the consistency guarantee — that one
    comes from the snapshot, which nothing else writes.
    """
    for attempt in range(FREEZE_ATTEMPTS):
        try:
            before = _identity(target)
            payload = read(target)
            after = _identity(target)
        except Refusal:
            raise
        except OSError:
            # A writer replacing the file is allowed to make one read fail; retry the read.
            before = after = None
            payload = b""
        except ValueError as error:
            if str(error) != "file_truncated":
                raise
            before = after = None
            payload = b""
        if before is not None and before == after and len(payload) == after[2]:
            return payload
        if attempt + 1 < FREEZE_ATTEMPTS:
            time.sleep(FREEZE_PAUSE_SECONDS)
    refuse("peer_capture_changed", path=str(target), reason="capture_not_settled")


def freeze_capture(capture_dir, staging, *, read=None):
    """Copy the enumerated capture into `staging`; return `[{"source", "target"}]` rows.

    `staging` must be a private directory nothing else writes (see `_snapshot`). The returned rows
    name the snapshot, not the live capture, so every later step reads bytes that cannot move.
    `read` is the verified single-read seam (`coordinator_io.read_bytes`); a caller that supplies
    its own must return those bytes without writing to `staging`.
    """
    read = read or verified_read
    root = Path(capture_dir)
    frozen = []
    for item in _capture_files(capture_dir):
        source = Path(item["source"])
        payload = _settled(source, read)
        relative = source.relative_to(root)
        target = Path(staging) / relative
        target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        target.write_bytes(payload)
        frozen.append({"source": str(target),
                       "target": "capture/" + relative.as_posix()})
    return frozen


def _expected(report, frozen):
    """`target -> sha256` for exactly what a fresh archive of this snapshot would contain."""
    rows = {"report.md": digest(report.encode("utf-8") if isinstance(report, str) else report)}
    for item in frozen:
        rows[item["target"]] = digest(Path(item["source"]).read_bytes())
    return rows


@contextmanager
def _snapshot(root):
    """A private staging directory inside the archive root, removed when the step ends."""
    staging = Path(tempfile.mkdtemp(prefix=".peer-capture-", dir=str(root)))
    try:
        yield staging
    finally:
        shutil.rmtree(staging, ignore_errors=True)


def _readback(destination, expected):
    manifest_path = Path(destination) / MANIFEST
    if not manifest_path.is_file():
        refuse("archive_manifest_mismatch", path=str(manifest_path))
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    recorded = {row["path"]: row["sha256"] for row in manifest.get("files", [])}
    if recorded != expected:
        refuse("archive_manifest_mismatch", path=str(destination),
               reason="capture_differs_from_archived_files")
    for relative, sha in expected.items():
        target = Path(destination) / relative
        if not target.is_file() or digest(target.read_bytes()) != sha:
            refuse("archive_manifest_mismatch", path=str(target),
                   reason="readback_hash_mismatch")


def archive_capture(root, *, trial_id, title, report, capture_dir, members,
                    issue=None, worktree=None):
    """Create or verify one trial archive; returns the receipt and a `retry` flag."""
    name = (delivery_name_for(issue, title) if issue is not None
            else name_for_trial(trial_id, title))
    destination = Path(root) / name
    with _snapshot(root) as staging:
        frozen = freeze_capture(capture_dir, staging)
        expected = _expected(report, frozen)
        if destination.exists():
            # Same capture, same directory: verify rather than mint a second attempt directory.
            _readback(destination, expected)
            return {"state": ARCHIVED, "name": name, "path": str(destination),
                    "retry": True, "comment": "archived: %s at %s" % (
                        destination, _created_at(destination))}
        receipt = create(
            root, issue=issue, trial=None if issue is not None else trial_id,
            title=title, worktree=worktree, report=report, files=frozen, name=name,
            members=members)
        _readback(receipt["path"], expected)
    receipt["retry"] = False
    return receipt


def declare_none(root, *, trial_id, reason):
    return _declare_none(root, trial=trial_id, reason=reason)


def lookup(root, *, trial_id):
    return _lookup(root, trial=trial_id)


def _created_at(destination):
    manifest = Path(destination) / MANIFEST
    try:
        return json.loads(
            manifest.read_text(encoding="utf-8"))["created_at"]
    except (OSError, ValueError, KeyError):
        return "unknown"
