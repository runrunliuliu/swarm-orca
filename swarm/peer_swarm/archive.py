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
"""

import json
from pathlib import Path

from coordinator_io import digest
from delivery_archive import (
    ARCHIVED, MANIFEST, create, declare_none as _declare_none, lookup as _lookup,
    name_for as delivery_name_for, name_for_trial)

from .errors import refuse

MAX_CAPTURE_FILES = 4096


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


def _expected(root, report, files):
    """`target -> sha256` for exactly what a fresh archive of this capture would contain."""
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


def archive_capture(root, *, trial_id, title, report, capture_dir, members,
                    issue=None, worktree=None):
    """Create or verify one trial archive; returns the receipt and a `retry` flag."""
    files = _capture_files(capture_dir)
    expected = _expected(root, report, files)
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
