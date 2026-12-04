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

Why there is a freeze step at all (issue #172). The file set and every digest used to come from two
different reads of the live capture directory — one when it was listed and hashed, one when
`create` copied it. A capture file still being written fell inside that window, so the finished
archive described a different file set than the one that had been verified and the trial failed as
`archive_manifest_mismatch` on evidence that was in fact fine. `open_freeze` is the boundary:

1. **enumerate** the capture, **read+verify** every file, then **enumerate again** and require the
   same set with the same kernel identity per file. A file that lands late, vanishes, or moves
   while the freeze runs makes that comparison fail, and the freeze is retried (bounded) instead of
   silently archiving the earlier, incomplete set. A capture that never settles is
   `peer_capture_changed`, before any archive directory exists.
2. **cross-check the capture's own manifests**: every `capture.json` a slot bundle wrote must list
   files the freeze actually holds, byte for byte. That is the difference between "each file I
   copied is self-consistent" and "the capture this trial declared is complete".
3. **persist one snapshot** (`freeze.v1.json` + the bytes) and rename it into place, so the
   manifest, the archive and any retry describe the same bytes. A later attempt verifies that
   snapshot and reuses it instead of re-reading the live capture; a difference in the live capture
   is *reported* to the caller, never folded into the archive.

Every archive-derived artifact comes from that snapshot, including the ones that are not files
copied from it: `report.md` and the index's `members` are rendered from the frozen
`trial-summary.json` (`frozen_summary`). Reading the live summary for the report while archiving the
frozen one produced a report whose own termination reason contradicted the evidence beside it (issue
#172 review); there is no code path left that can do that.

Durability of the published snapshot is stated where it is made: each frozen file goes through
`write_new` (create, write, `fsync`, `fsync` its directory), the snapshot directory is fsynced,
`os.rename` publishes it and its parent is fsynced again. No global `sync` is used. That is the same
boundary `delivery_archive` relies on — an fsync-ordered rename on the filesystem holding the state
directory — not a claim about a server-side or power-loss guarantee beyond it.

Completeness after the freeze rests on one lifecycle fact, stated in the Runner document as well:
the only writer of `<stateDir>/captures/**` is the scheduler process holding the journal lock, and
its capture writes all return before `_release`/`_archive` run in that same thread. The re-enumerate
step is the guard against that fact being violated, not the explanation of why it holds.
"""

import json
import os
import shutil
import stat
import tempfile
import time
from pathlib import Path

from coordinator_io import digest, fsync_dir, read_bytes as verified_read, write_new
from delivery_archive import (
    ARCHIVED, MANIFEST, create, declare_none as _declare_none, lookup as _lookup,
    name_for as delivery_name_for, name_for_trial)

from . import summary as summary_module
from .errors import Refusal, refuse

MAX_CAPTURE_FILES = 4096
# The capture's own per-bundle manifest (`capture_module.write_bundle` writes it last).
BUNDLE_MANIFEST = "capture.json"
BUNDLE_KIND = "peer_trial_capture"
# The persisted freeze: a directory of bytes plus this manifest, renamed into place as one unit.
FREEZE_MANIFEST = "freeze.v1.json"
FREEZE_KIND = "peer_capture_freeze"
FREEZE_SCHEMA_VERSION = 1
# A capture whose set or identities move is re-enumerated a bounded number of times. The bound
# matters more than its value: a capture that never settles is a named refusal, never a wait
# without end.
FREEZE_ATTEMPTS = 3
FREEZE_PAUSE_SECONDS = 0.05


def _listing(directory):
    """`[(relative posix path, Path)]` for one capture tree, bounded and symlink-free."""
    root = Path(directory)
    if not root.is_dir():
        refuse("peer_capture_missing", path=str(root))
    files = []
    for target in sorted(root.rglob("*")):
        if target.is_dir():
            continue
        if target.is_symlink() or not target.is_file():
            refuse("peer_capture_invalid", path=str(target), reason="regular_file_required")
        files.append((target.relative_to(root).as_posix(), target))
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
    two writes inside one tick can leave an identical identity. It bounds a *torn* file (a
    half-written export is not frozen as if it were final); the consistency guarantee comes from
    the snapshot, which nothing else writes.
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


def _assert_declared(root, digests):
    """Every bundle's own `capture.json` must describe files this freeze actually holds.

    `capture_module.write_bundle` writes that manifest after its files, so it is the capture's own
    statement of what it captured. Cross-checking it is what turns "each copied file is
    self-consistent" into "the declared capture is complete": a bundle file missing from the freeze,
    or one whose bytes moved, is `peer_capture_invalid` here rather than a silently shorter archive.
    """
    for manifest_path in sorted(Path(root).rglob(BUNDLE_MANIFEST)):
        try:
            document = json.loads(manifest_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            refuse("peer_capture_invalid", path=str(manifest_path),
                   reason="capture_manifest_unreadable")
        if not isinstance(document, dict) or document.get("kind") != BUNDLE_KIND:
            # Some other tool's `capture.json` (an evaluator bundle, say) declares nothing here.
            continue
        prefix = manifest_path.parent.relative_to(root).as_posix()
        prefix = "" if prefix == "." else prefix + "/"
        for row in document.get("files") or []:
            relative = prefix + str(row.get("path"))
            if digests.get(relative) != row.get("sha256"):
                refuse("peer_capture_invalid", path=str(manifest_path),
                       target="capture/" + relative, reason="capture_manifest_mismatch")


def _freeze_once(root, staging, read):
    """One attempt: list, read+verify into `staging`, then require the live set is unchanged.

    Returns the digests the snapshot holds, or `None` when the capture moved while it was being
    read (a new, vanished or rewritten file); the caller retries.
    """
    digests, identities = {}, {}
    for relative, source in _listing(root):
        payload = _settled(source, read)
        target = Path(staging) / relative
        target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        write_new(target, payload)
        digests[relative] = digest(payload)
        identities[relative] = _identity(source)
    # The second enumeration is the completeness step: a file that appeared after the first listing
    # is in this set but not in the snapshot, and a rewritten file has moved its identity. Either
    # way the capture this archive would describe is not the capture that existed when it started.
    try:
        current = {relative: _identity(source) for relative, source in _listing(root)}
    except OSError:
        return None
    if sorted(current) != sorted(identities):
        return None
    if any(current[relative] != identities[relative] for relative in identities):
        return None
    return digests


def _persist(snapshot, staging, digests):
    """Seal one frozen snapshot and move it into place as a single unit."""
    manifest = {
        "schemaVersion": FREEZE_SCHEMA_VERSION,
        "kind": FREEZE_KIND,
        "fileCount": len(digests),
        "files": [{"path": relative, "sha256": digest_value}
                  for relative, digest_value in sorted(digests.items())],
    }
    write_new(Path(staging) / FREEZE_MANIFEST,
              (json.dumps(manifest, indent=2, sort_keys=True) + "\n").encode("utf-8"))
    # `write_new` fsyncs each file and the directory holding it; the staging root itself must be
    # fsynced too, because a file under a new subdirectory only proves that subdirectory's entry.
    fsync_dir(staging)
    os.rename(staging, snapshot)
    # The rename is the publish step: without this the snapshot can come back absent after a crash
    # even though every file in it was durable, and a retry would freeze a second time.
    fsync_dir(Path(snapshot).parent)


def _verified_snapshot(snapshot):
    """The rows and digests of an existing snapshot, or a refusal naming what no longer verifies."""
    manifest_path = Path(snapshot) / FREEZE_MANIFEST
    try:
        document = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        refuse("peer_capture_changed", path=str(manifest_path),
               reason="frozen_capture_unreadable")
    if (not isinstance(document, dict) or document.get("kind") != FREEZE_KIND
            or document.get("schemaVersion") != FREEZE_SCHEMA_VERSION):
        refuse("peer_capture_changed", path=str(manifest_path),
               reason="frozen_capture_unrecognized")
    recorded = [row for row in document.get("files") or [] if isinstance(row, dict)]
    expected = {row.get("path") for row in recorded}
    present = {path.relative_to(snapshot).as_posix()
               for path in Path(snapshot).rglob("*")
               if path.is_file() and path.relative_to(snapshot).as_posix() != FREEZE_MANIFEST}
    if present != expected:
        refuse("peer_capture_changed", path=str(snapshot), reason="frozen_capture_incomplete",
               missing=sorted(expected - present)[:8], extra=sorted(present - expected)[:8])
    rows, digests = [], {}
    for row in recorded:
        target = Path(snapshot) / row["path"]
        if target.is_symlink() or not target.is_file() \
                or digest(target.read_bytes()) != row["sha256"]:
            refuse("peer_capture_changed", path=str(target), reason="frozen_capture_changed")
        digests[row["path"]] = row["sha256"]
    return _rows(snapshot, digests), digests


def _compare_live(root, frozen):
    """How the live capture differs from the frozen snapshot, as data rather than an exception."""
    try:
        listing = _listing(root)
    except Refusal as refusal:
        return {"reason": refusal.code, "paths": sorted(frozen)}
    live = {}
    for relative, source in listing:
        try:
            live[relative] = digest(verified_read(source))
        except (OSError, ValueError):
            live[relative] = None
    changed = sorted(set(live) ^ set(frozen))
    changed += sorted(relative for relative in set(live) & set(frozen)
                      if live[relative] != frozen[relative])
    return {"reason": None, "paths": changed}


def open_freeze(capture_dir, snapshot_dir, *, read=None):
    """The frozen evidence of one capture: create the snapshot once, then verify and reuse it.

    Returns `{"files": rows, "state": "created"|"reused", "changed": {"reason", "paths"}}`. `files`
    is what `archive_capture` archives; `changed` is non-empty only on reuse, when the live capture
    no longer matches the frozen bytes — reported, never folded into the archive and never a reason
    to mint a second snapshot.

    `read` is the verified single-read seam (`coordinator_io.read_bytes`); injecting one is how a
    test puts a writer inside the enumerate/read window deterministically.
    """
    read = read or verified_read
    root = Path(capture_dir)
    snapshot = Path(snapshot_dir)
    if (snapshot / FREEZE_MANIFEST).is_file():
        rows, digests = _verified_snapshot(snapshot)
        return {"files": rows, "state": "reused", "changed": _compare_live(root, digests)}
    parent = snapshot.parent
    parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    for attempt in range(FREEZE_ATTEMPTS):
        staging = Path(tempfile.mkdtemp(prefix=".freeze-", dir=str(parent)))
        try:
            digests = _freeze_once(root, staging, read)
            if digests is not None:
                _assert_declared(root, digests)
                _persist(snapshot, staging, digests)
                # The rows name the sealed snapshot, never the attempt directory that was renamed
                # into it: those paths do not exist once `os.rename` returns.
                return {"files": _rows(snapshot, digests), "state": "created",
                        "changed": {"reason": None, "paths": []}}
        finally:
            # `os.rename` moved the staging directory away on success; on any other path (retry,
            # refusal) the attempt's bytes are dropped instead of being left beside the snapshot.
            shutil.rmtree(staging, ignore_errors=True)
        if attempt + 1 < FREEZE_ATTEMPTS:
            time.sleep(FREEZE_PAUSE_SECONDS)
    refuse("peer_capture_changed", path=str(root), reason="capture_changed_during_freeze")


def _rows(snapshot, digests):
    return [{"source": str(Path(snapshot) / relative), "target": "capture/" + relative}
            for relative in sorted(digests)]


SUMMARY_TARGET = "capture/trial-summary.json"


def has_freeze(snapshot_dir):
    """Whether this trial's capture was already frozen (and therefore must not be re-frozen)."""
    return (Path(snapshot_dir) / FREEZE_MANIFEST).is_file()


def frozen_summary(files):
    """The trial summary the archive's own report and member list are rendered from.

    `files` is the frozen row set, so this reads the bytes the snapshot verified — never the live
    `captures/trial-summary.json`, which a later attempt must not consult (its difference is
    reported separately, and folding it in would make `report.md` disagree with the evidence it
    describes). A missing or unreadable frozen summary is a named refusal: there is nothing
    trustworthy to render, and re-freezing would replace evidence rather than report the problem.
    """
    for item in files:
        if item["target"] == SUMMARY_TARGET:
            try:
                document = json.loads(Path(item["source"]).read_bytes().decode("utf-8"))
            except (OSError, UnicodeDecodeError, ValueError):
                refuse("peer_summary_invalid", field="frozen.trial-summary.json",
                       reason="not_json")
            return summary_module.validate(document)
    refuse("peer_capture_invalid", reason="frozen_summary_missing", target=SUMMARY_TARGET)


def _expected(report, files):
    """`target -> sha256` for exactly what a fresh archive of these frozen files would contain."""
    rows = {"report.md": digest(report.encode("utf-8") if isinstance(report, str) else report)}
    for item in files:
        rows[item["target"]] = digest(Path(item["source"]).read_bytes())
    return rows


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


def archive_capture(root, *, trial_id, title, files, issue=None, worktree=None):
    """Create or verify one trial archive from an already frozen capture.

    `files` is `open_freeze(...)["files"]`. Nothing here reads the live capture directory: the file
    set, the report and the member list all come from the frozen snapshot, so a capture that keeps
    changing cannot make the manifest, the read-back and the retry describe three different file
    sets — and cannot make the report describe a summary other than the one archived beside it.
    """
    document = frozen_summary(files)
    report = summary_module.report(document)
    members = [row["memberId"] for row in document["members"]]
    expected = _expected(report, files)
    name = (delivery_name_for(issue, title) if issue is not None
            else name_for_trial(trial_id, title))
    destination = Path(root) / name
    if destination.exists():
        # Same capture, same directory: verify rather than mint a second attempt directory.
        _readback(destination, expected)
        return {"state": ARCHIVED, "name": name, "path": str(destination),
                "retry": True, "comment": "archived: %s at %s" % (
                    destination, _created_at(destination))}
    receipt = create(
        root, issue=issue, trial=None if issue is not None else trial_id,
        title=title, worktree=worktree, report=report, files=files, name=name,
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
