"""Candidate intake and baseline-relative edit-surface verification.

Two rules drive this module:

1. **Bytes, not paths.** A submission names plain relative paths under one registered candidate
   root. Each component is opened with `O_NOFOLLOW`, the file must be regular, bounded and
   unchanged between `fstat` and the completed read; the caller then stores and evaluates the bytes
   it received. A mutable worktree path can therefore change afterwards without changing what was
   evaluated.
2. **Baseline coordinates, not candidate offsets.** `verify_edit_surface` diffs the rebuilt
   candidate against the pinned baseline and checks every non-equal opcode against the adapter's
   allowed baseline line ranges. A worker cannot move an edit into an allowed range by shifting
   lines; insertions are checked at their baseline boundary (`s <= p <= e + 1`), so inserting
   immediately before the first or after the last line of an allowed region is inside it, while
   inserting one line outside is refused.
"""

import difflib
import fnmatch
import os
import re
import stat

from coordinator_io import canonical, digest

from .errors import refuse

MAX_FILE_BYTES = 4 * 1024 * 1024
MAX_FILES = 256
MAX_TOTAL_BYTES = 16 * 1024 * 1024

# A path component may start with `.`, `_` or `-`: normal scaffolds and Python packages contain
# `.gitignore`, `__init__.py` and similar names. `.` and `..` are rejected separately below.
_COMPONENT = re.compile(r"^[A-Za-z0-9._-]{1,128}$")
_GLOB_SAFE = re.compile(r"^[A-Za-z0-9*?\[\]._/-]+$")


def normalize_path(value):
    """A plain relative POSIX path: no absolute form, no `..`, no separators that hide one."""
    if not isinstance(value, str) or not value or len(value.encode("utf-8")) > 512:
        refuse("evaluator_candidate_path_unsafe", path=repr(value))
    if value.startswith("/") or "\\" in value or "\x00" in value:
        refuse("evaluator_candidate_path_unsafe", path=value)
    parts = value.split("/")
    for part in parts:
        if part in ("", ".", "..") or not _COMPONENT.match(part):
            refuse("evaluator_candidate_path_unsafe", path=value)
    return "/".join(parts)


def normalize_glob(value):
    """A safe relative glob for `allowedNewFiles`; `**` is allowed only as a plain component."""
    if not isinstance(value, str) or not value or value.startswith("/") or ".." in value.split("/"):
        refuse("evaluator_edit_surface_invalid", pattern=repr(value))
    if "\\" in value or "\x00" in value or not _GLOB_SAFE.match(value):
        refuse("evaluator_edit_surface_invalid", pattern=value)
    return value


def _glob_match(path, pattern):
    """Component-wise glob: `*`/`?`/`[]` stay inside one component; `**` spans components.

    `fnmatch.fnmatchcase` alone lets `*` cross `/`, so a declared `src/*.py` would also admit
    `src/sub/extra.py`. Matching component by component keeps the declared new-file surface as
    narrow as it reads, while `**` stays available as an explicit any-depth component.
    """
    path_parts = path.split("/")
    pattern_parts = pattern.split("/")

    def match(index, position):
        if position == len(pattern_parts):
            return index == len(path_parts)
        if pattern_parts[position] == "**":
            return any(match(skip, position + 1)
                       for skip in range(index, len(path_parts) + 1))
        if index == len(path_parts):
            return False
        return (fnmatch.fnmatchcase(path_parts[index], pattern_parts[position])
                and match(index + 1, position + 1))

    return match(0, 0)


def _read_regular(path, fd):
    """Read one regular file through an already opened descriptor, bounded and race-checked."""
    before = os.fstat(fd)
    if not stat.S_ISREG(before.st_mode):
        refuse("evaluator_candidate_path_unsafe", path=path, reason="not_regular")
    if before.st_size > MAX_FILE_BYTES:
        refuse("evaluator_candidate_too_large", path=path, size=before.st_size,
               limit=MAX_FILE_BYTES)
    chunks, remaining = [], before.st_size
    while remaining:
        chunk = os.read(fd, min(remaining, 1 << 20))
        if not chunk:
            break
        chunks.append(chunk)
        remaining -= len(chunk)
    raw = b"".join(chunks)
    after = os.fstat(fd)
    identity = (before.st_dev, before.st_ino, before.st_size,
                before.st_mtime_ns, before.st_ctime_ns)
    changed = (after.st_dev, after.st_ino, after.st_size,
               after.st_mtime_ns, after.st_ctime_ns) != identity
    if changed or len(raw) != before.st_size:
        refuse("evaluator_candidate_raced", path=path)
    return raw


def _open_at(directory_fd, name, flags, *, path):
    """openat with a typed refusal: a symlink or wrong type is a contract error, not OSError.

    `O_NONBLOCK` is added unconditionally so a FIFO cannot block the *open* before the regular-file
    check runs; it has no effect on a regular file. The type check still happens immediately after
    the open, before any read.
    """
    try:
        return os.open(name, flags | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory_fd)
    except FileNotFoundError:
        refuse("evaluator_candidate_missing", path=path)
    except OSError as error:
        refuse("evaluator_candidate_path_unsafe", path=path, errno=error.errno)


def capture_file(root, relative, *, limit=MAX_FILE_BYTES):
    """Copy one candidate file's bytes into memory from a registered root.

    The root itself is resolved by the caller (the trusted Runner registers it); every component
    below is opened relative to its parent so a symlinked directory or file is refused rather than
    followed.
    """
    relative = normalize_path(relative)
    parts = relative.split("/")
    try:
        directory_fd = os.open(str(root), os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
                               | os.O_NONBLOCK)
    except OSError as error:
        refuse("evaluator_candidate_path_unsafe", path=relative, errno=error.errno)
    try:
        for part in parts[:-1]:
            child = _open_at(directory_fd, part, os.O_RDONLY | os.O_DIRECTORY,
                             path=relative)
            os.close(directory_fd)
            directory_fd = child
        fd = _open_at(directory_fd, parts[-1], os.O_RDONLY, path=relative)
    finally:
        os.close(directory_fd)
    try:
        raw = _read_regular(relative, fd)
    finally:
        os.close(fd)
    if len(raw) > limit:
        refuse("evaluator_candidate_too_large", path=relative, size=len(raw), limit=limit)
    return {"path": relative, "raw": raw, "sha256": digest(raw), "size": len(raw)}


def capture_files(root, paths):
    """Capture a submission's files in stable order, with count and total-size bounds."""
    if not isinstance(paths, list) or not paths:
        refuse("evaluator_candidate_invalid", reason="files_required")
    if len(paths) > MAX_FILES:
        refuse("evaluator_candidate_too_large", files=len(paths), limit=MAX_FILES)
    seen, captures, total = set(), [], 0
    # Validate the whole path list before reading anything, so a duplicate or unsafe entry is a
    # contract refusal rather than an incidental "file missing" from the first capture.
    for entry in paths:
        relative = normalize_path(entry)
        if relative in seen:
            refuse("evaluator_candidate_invalid", reason="duplicate_path", path=relative)
        seen.add(relative)
    for entry in sorted(seen):
        capture = capture_file(root, entry)
        total += capture["size"]
        if total > MAX_TOTAL_BYTES:
            refuse("evaluator_candidate_too_large", total=total, limit=MAX_TOTAL_BYTES)
        captures.append(capture)
    return captures


def manifest_of(captures):
    """The immutable manifest recorded before queueing; it is what the evaluation re-reads."""
    return [{"path": item["path"], "sha256": item["sha256"], "size": item["size"]}
            for item in sorted(captures, key=lambda entry: entry["path"])]


def manifest_hash(manifest):
    return digest(canonical(manifest))


def tree_files(root):
    """Every regular file under a baseline root, refusing symlinks and special files.

    Used once at trial registration to pin the clean scaffold. The walk does not follow links and
    reports the offending relative path, so an accidentally linked scaffold fails registration
    instead of silently becoming part of the baseline.
    """
    if not isinstance(root, str) or not os.path.isabs(root):
        refuse("evaluator_baseline_invalid", reason="absolute_path_required")
    base = os.path.realpath(root)
    if not os.path.isdir(base):
        refuse("evaluator_baseline_invalid", reason="directory_required")
    found, pending, total = [], [""], 0
    while pending:
        relative = pending.pop()
        directory = os.path.join(base, relative) if relative else base
        with os.scandir(directory) as entries:
            for entry in sorted(entries, key=lambda item: item.name):
                child = f"{relative}/{entry.name}" if relative else entry.name
                if entry.is_symlink():
                    refuse("evaluator_baseline_unsafe", path=child, reason="symlink")
                if entry.is_dir(follow_symlinks=False):
                    pending.append(child)
                elif entry.is_file(follow_symlinks=False):
                    capture = capture_file(base, child)
                    total += capture["size"]
                    if len(found) + 1 > MAX_FILES or total > MAX_TOTAL_BYTES:
                        refuse("evaluator_baseline_invalid", reason="baseline_too_large",
                               files=len(found) + 1, total=total)
                    found.append(capture)
                else:
                    refuse("evaluator_baseline_unsafe", path=child, reason="not_regular")
    if not found:
        refuse("evaluator_baseline_invalid", reason="empty_baseline")
    return sorted(found, key=lambda item: item["path"])


def _decode(path, raw):
    try:
        return raw.decode("utf-8")
    except UnicodeDecodeError:
        refuse("evaluator_edit_unsupported_file", path=path, reason="not_utf8_text")


def _allowed(ranges, start, end):
    """`start`/`end` are 1-based baseline lines; `start == end == 0` is an insertion boundary."""
    for low, high in ranges:
        if start == 0:  # insertion before baseline line `end`
            if low <= end + 1 <= high + 1:
                return True
        elif low <= start and end <= high:
            return True
    return False


def validate_surface(surface):
    """Normalize an adapter-declared surface; unknown keys are a contract error, not a default."""
    if not isinstance(surface, dict):
        refuse("evaluator_edit_surface_invalid", reason="object_required")
    allowed_keys = {"allowedLineRanges", "allowedNewFiles", "deletableFiles"}
    unknown = sorted(set(surface) - allowed_keys)
    if unknown:
        refuse("evaluator_edit_surface_invalid", fields=unknown)
    ranges = surface.get("allowedLineRanges", {})
    if not isinstance(ranges, dict):
        refuse("evaluator_edit_surface_invalid", field="allowedLineRanges")
    normalized = {}
    for path, value in ranges.items():
        path = normalize_path(path)
        if not isinstance(value, list) or not value:
            refuse("evaluator_edit_surface_invalid", path=path)
        rows = []
        for row in value:
            if (not isinstance(row, list) or len(row) != 2
                    or any(isinstance(item, bool) or not isinstance(item, int) for item in row)):
                refuse("evaluator_edit_surface_invalid", path=path, range=repr(row))
            low, high = row
            if not 1 <= low <= high:
                refuse("evaluator_edit_surface_invalid", path=path, range=[low, high])
            rows.append([low, high])
        normalized[path] = sorted(rows)
    new_files = [normalize_glob(item) for item in surface.get("allowedNewFiles", [])]
    deletable = [normalize_path(item) for item in surface.get("deletableFiles", [])]
    return {"allowedLineRanges": normalized, "allowedNewFiles": new_files,
            "deletableFiles": deletable}


def verify_edit_surface(baseline, candidate, surface):
    """Check a rebuilt candidate against baseline-coordinate allowed ranges.

    `baseline`/`candidate` map relative paths to bytes. Returns a report of the edits that were
    accepted; any edit outside the declared surface raises `Refusal` with the offending path and
    baseline lines.
    """
    surface = validate_surface(surface)
    ranges = surface["allowedLineRanges"]
    edits, new_files, removed = [], [], []
    for path in sorted(baseline):
        if path not in candidate:
            if path in surface["deletableFiles"]:
                removed.append(path)
                continue
            refuse("evaluator_edit_outside_surface", path=path, reason="file_removed")
        if baseline[path] == candidate[path]:
            continue
        if path not in ranges:
            refuse("evaluator_edit_outside_surface", path=path, reason="no_allowed_range")
        old = _decode(path, baseline[path]).splitlines(keepends=True)
        new = _decode(path, candidate[path]).splitlines(keepends=True)
        matcher = difflib.SequenceMatcher(None, old, new, autojunk=False)
        changed = False
        for tag, i1, i2, j1, j2 in matcher.get_opcodes():
            if tag == "equal":
                continue
            changed = True
            if i1 == i2:
                ok = _allowed(ranges[path], 0, i1)
                baseline_lines = [i1 + 1, i1]  # an insertion has an empty baseline extent
            else:
                ok = _allowed(ranges[path], i1 + 1, i2)
                baseline_lines = [i1 + 1, i2]
            if not ok:
                refuse("evaluator_edit_outside_surface", path=path, tag=tag,
                       baselineLines=baseline_lines)
            edits.append({"path": path, "tag": tag, "baselineLines": baseline_lines,
                          "candidateLines": [j1 + 1, j2]})
        if not changed:  # bytes differ but no line opcode: trailing-newline only edit
            refuse("evaluator_edit_outside_surface", path=path, reason="unrepresentable_change")
    for path in sorted(set(candidate) - set(baseline)):
        normalized = normalize_path(path)
        if not any(_glob_match(normalized, pattern)
                   for pattern in surface["allowedNewFiles"]):
            refuse("evaluator_edit_outside_surface", path=normalized, reason="new_file_refused")
        new_files.append(normalized)
    return {"edits": edits, "newFiles": new_files, "removedFiles": removed,
            "baselineFiles": len(baseline),
            "changedFiles": len({edit["path"] for edit in edits})}
