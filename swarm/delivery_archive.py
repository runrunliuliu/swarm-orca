"""Name, register and look up the *evidence* archive directory of one delivery.

Why this module exists (issue #109): "archive" names two unrelated things in this protocol, and
only one of them used to be queryable.

  * `worktree archive` is Orca metadata: it flips `isArchived` and records no path, no time and no
    file. It is proof that a workspace row was put away, never that anything was archived.
  * The evidence archive directory `<archive root>/<name>/` is the files: the delivery report and
    the evidence it cites. A delivery could finish, archive the workspace, and create no such
    directory while every step reported success.

The gap was never a missing copy: nobody owned the name, nobody registered the directory, and no
query could answer "where is the archive of issue N / of worktree W". Measured on an existing root
(issue #109): 65/117 directories had no index at all, 15 different index filenames were in use,
only 5/117 were reachable by worktree selector and 7/117 by issue reference.

So the contract is mechanical, not a prompt convention:

  * **who names** — this module, from `issue-<number>-<slug of the title>`. A collision appends a
    UTC stamp instead of reusing or overwriting the existing directory.
  * **who registers** — one call appends the index line and returns the comment value:
    `<archive root>/index.jsonl` (append-only, one JSON line per decision) is the registration,
    and the worktree comment `archived: <dir> at <timestamp>` (carrier B in the issue) is the
    pointer the caller writes from that value. The index survives a removed worktree, which is
    the case the comment alone loses; a comment the caller never writes is caught by the delivery
    step, not by this module.
  * **how to look up** — `lookup(root, issue=...)` / `lookup(root, worktree=...)` /
    `lookup(root, trial=...)` reads the index, and the CLI `lookup` exposes the same three keys
    (`--issue` / `--worktree` / `--trial`, exactly one). Names are never parsed to answer it.
  * **"no evidence archive" is a value, not a default** — `declare_none` appends an explicit
    `kind: "none"` line with a reason and returns `archived: none (<reason>)` for the comment.
    A missing directory therefore reads as `none` only when someone declared it.

Four states, never collapsed into two:

| state | meaning |
| --- | --- |
| `archived` | a decision exists and the directory, its manifest and the manifest digest still match |
| `unverified` | a decision exists but the directory/manifest no longer verifies, or the index tail is a crash fragment — this is **not** `none` |
| `none` | a `kind: "none"` declaration exists, with its reason |
| `unknown` | nothing was ever declared for that key — the "no step was responsible" case this issue is about |

Not in scope here, on purpose: moving or renaming existing archives, deciding that a directory's
*content* is complete (the read-back contract is per-file SHA256 + fsync, and per-file digests are
already recorded in the manifest), and writing Orca's task database.
"""

from __future__ import annotations

import argparse
import fcntl
import json
import os
import re
import stat
import sys
from datetime import datetime, timezone
from pathlib import Path

from coordinator_io import canonical, digest, fsync_dir, now, path, publish_new, require

INDEX = "index.jsonl"
MANIFEST = "manifest.json"
REPORT = "report.md"
SCHEMA_VERSION = 1
RESERVED = (MANIFEST, REPORT, INDEX)

# The one naming rule. A hand-invented name cannot be reverse-looked-up by anything, which is the
# observed 7-styles-in-one-root problem; a mechanical name plus the index makes the name itself
# non-load-bearing.
NAME_PATTERN = re.compile(
    r"^(?:issue-[1-9][0-9]*-|trial-)(?:[a-z0-9]+)(?:-[a-z0-9]+)*"
    r"(?:-[0-9]{8}T[0-9]{6}Z)?$")

# Carrier B: the worktree comment value. One line, three shapes, no free text around them, so a
# regex can check the contract and `unverified` cannot be read as `none`.
COMMENT_PATTERN = re.compile(
    r"^archived: (?:"
    r"(?P<directory>/[^\n]*?) at (?P<at>[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.+Z-]+)"
    r"|none \((?P<none_reason>[^()\n]+)\)"
    r"|unverified \((?P<unverified_reason>[^()\n]+)\)"
    r")$",
    re.MULTILINE,
)

# States, in the precedence `lookup` reports them. An entry that was registered but no longer
# verifies outranks one that still does: "partly unknown" is not "archived".
ARCHIVED, UNVERIFIED, NONE, UNKNOWN = "archived", "unverified", "none", "unknown"


def root_directory(value):
    """The archive root is deployment input; this only checks it is the caller's private directory."""
    target = path(str(value), directory=True)
    info = target.stat()
    require(info.st_uid == os.getuid() and not stat.S_IMODE(info.st_mode) & 0o022,
            "archive_root_not_private")
    return target


def slug(title):
    words = re.findall(r"[a-z0-9]+", title.lower())
    require(words, "archive_title_unusable")
    text = "-".join(words)
    # A long title is truncated on a word boundary so the name stays readable and stable.
    truncated = text[:40].rstrip("-")
    return truncated or text[:40]


def name_for(issue, title):
    require(type(issue) is int and issue > 0, "archive_issue_invalid")
    return f"issue-{issue}-{slug(title)}"


def name_for_trial(trial, title):
    """One naming rule for a trial too: `trial-<trial-id>-<slug>` (M0 §7.1).

    The trial id is slugged like the title because a plan's id is not restricted to a filename
    alphabet; the index — not the directory name — is the reverse lookup, so this is a mechanical
    restriction rather than an identity.
    """
    require(isinstance(trial, str) and trial.strip(), "archive_trial_invalid")
    return f"trial-{slug(trial)}-{slug(title)}"


def relative_target(value):
    require(isinstance(value, str) and value and not value.startswith("/")
            and all(part not in (".", "..", "") for part in value.split("/")),
            "archive_target_path_required")
    require(value not in RESERVED, "archive_target_reserved")
    return value


def worktree_selector(value):
    """`<repoId>::<path>`; a bare absolute path is accepted for lookup, never stored."""
    require(isinstance(value, str) and value.strip(), "archive_worktree_required")
    return value


def stored_worktree(value):
    """The selector stored in the index must be the full `<repoId>::<path>` form.

    `lookup` accepts a bare path because a reader may have only that; a *stored* bare path would
    create an entry the documented full selector cannot find, which is the reverse-lookup gap this
    module exists to close.
    """
    selector = worktree_selector(value)
    require("::" in selector, "archive_worktree_selector_required")
    return selector


def _stamp():
    return datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")


def _write_file(target, raw):
    """Create one archive file with O_EXCL, fsync it, then fsync the directories it needed."""
    created = []
    parent = target.parent
    while not parent.exists():
        created.append(parent)
        parent = parent.parent
    for directory in reversed(created):
        os.mkdir(directory, 0o700)
    fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try:
        view = memoryview(raw)
        while view:
            view = view[os.write(fd, view):]
        os.fsync(fd)
    finally:
        os.close(fd)
    for directory in created + [target.parent]:
        fsync_dir(directory)


def _append(root, line, *, index=INDEX):
    """Append one complete line to the index and read it back under the same lock.

    The single `os.write` under the lock is what keeps an append to one line: a crash can still
    leave a fragment, which is why `lookup` reports an unparsable tail as `unverified`, never as
    "no declaration". The read-back stays inside the lock, so a concurrent delivery's append cannot
    land between our write and the check and make a successful append look torn.

    `index` is the file name, defaulted so this module's own contract is unchanged: another index in
    the same root (the retrospective report index) reuses this append — one implementation of the
    lock, the single write, the fsync and the read-back — instead of forking it.
    """
    target = root / index
    created = not target.exists()
    fd = os.open(target, os.O_RDWR | os.O_APPEND | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    try:
        info = os.fstat(fd)
        require(stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid()
                and stat.S_IMODE(info.st_mode) == 0o600, "archive_index_mode_invalid")
        fcntl.flock(fd, fcntl.LOCK_EX)
        raw = canonical(line) + b"\n"
        view = memoryview(raw)
        while view:
            view = view[os.write(fd, view):]
        os.fsync(fd)
        size = os.fstat(fd).st_size
        require(os.pread(fd, size, 0).splitlines(keepends=True)[-1:] == [raw],
                "archive_index_readback_changed")
    finally:
        os.close(fd)
    if created:
        fsync_dir(root)
    return raw


def _read_index(root):
    """Parsed lines plus an explicit flag for a torn/unparsable tail (a crash fragment)."""
    target = root / INDEX
    if not target.exists():
        return [], False
    raw = target.read_bytes()
    if not raw:
        return [], False
    lines = raw.split(b"\n")
    terminated = raw.endswith(b"\n")
    body = lines[:-1] if terminated else lines
    rows, tail_incomplete = [], not terminated
    for number, line in enumerate(body):
        if not line.strip():
            continue
        try:
            row = json.loads(line.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            if number == len(body) - 1:
                tail_incomplete = True
                continue
            raise ValueError("archive_index_line_invalid")
        require(isinstance(row, dict) and row.get("kind") in ("archive", "none")
                and row.get("schema_version") == SCHEMA_VERSION, "archive_index_line_invalid")
        rows.append(row)
    return rows, tail_incomplete


def _matches(row, issue, worktree, trial=None):
    if issue is not None and row.get("issue") != issue:
        return False
    if trial is not None and row.get("trial") != trial:
        return False
    if worktree is not None:
        recorded = row.get("worktree")
        if not isinstance(recorded, str):
            return False
        if recorded != worktree and not (
                worktree.startswith("/") and recorded.endswith("::" + worktree)):
            return False
    return True


def _verify_entry(row):
    """A registered entry still verifies only if the directory and the manifest digest match."""
    directory = Path(row.get("path", ""))
    if not row.get("path") or not directory.is_absolute() or not directory.is_dir():
        return UNVERIFIED, "directory_missing"
    manifest = directory / MANIFEST
    if not manifest.is_file():
        return UNVERIFIED, "manifest_missing"
    if digest(manifest.read_bytes()) != row.get("manifest_sha256"):
        return UNVERIFIED, "manifest_changed"
    return ARCHIVED, None


def comment_for(row):
    """The worktree-comment value for one index row (carrier B)."""
    if row.get("kind") == "none":
        return f"archived: none ({row['reason']})"
    return f"archived: {row['path']} at {row['created_at']}"


def parse_comment(text):
    """Return the declared archive state from a worktree comment, or None when it is absent.

    Two `archived:` lines are ambiguous rather than "last one wins": a comment is a decision, and
    silently preferring one of two decisions is how a stale path outlives its replacement.
    """
    require(text is None or isinstance(text, str), "archive_comment_not_text")
    matches = list(COMMENT_PATTERN.finditer(text or ""))
    require(len(matches) <= 1, "archive_comment_ambiguous")
    if not matches:
        return None
    match = matches[0]
    if match.group("directory") is not None:
        return {"state": ARCHIVED, "path": match.group("directory"), "at": match.group("at")}
    if match.group("none_reason") is not None:
        return {"state": NONE, "reason": match.group("none_reason")}
    return {"state": UNVERIFIED, "reason": match.group("unverified_reason")}


def create(root, *, issue=None, title, worktree=None, report, files=(), name=None,
           trial=None, members=None, exact_name=False):
    """Create `<archive root>/<name>/`, register it, and return its receipt.

    `report` is the delivery report text written as `report.md`. `files` is
    `[{"source": <absolute file>, "target": <archive-relative path>}]`: every listed file is copied,
    re-hashed and sealed in `manifest.json`; a missing source becomes a recorded gap, never a
    silently shorter archive. The archive is created before anything is written into it, so a
    failure leaves a private, readable directory for the caller to inspect — this module never
    deletes or overwrites one. `exact_name` refuses with `archive_destination_exists` when the
    resolved name is taken instead of appending a stamp — for callers that pre-computed paths
    inside the directory and cannot survive a rename.
    """
    root = root_directory(root)
    # Exactly one key: an issue-backed delivery and a trial are different archives, and a name
    # that carried both would make the reverse lookup ambiguous.
    require((issue is None) != (trial is None), "archive_key_invalid")
    if issue is not None:
        worktree = stored_worktree(worktree)
        require(type(issue) is int and issue > 0, "archive_issue_invalid")
    else:
        require(isinstance(trial, str) and trial.strip(), "archive_trial_invalid")
        worktree = stored_worktree(worktree) if worktree is not None else None
        require(members is None or isinstance(members, (list, tuple)), "archive_members_invalid")
    require(isinstance(report, (str, bytes)) and report, "archive_report_required")
    require(isinstance(files, (list, tuple)), "archive_files_invalid")
    if issue is not None:
        base = name_for(issue, title) if name is None else name
    else:
        base = name_for_trial(trial, title) if name is None else name
    require(NAME_PATTERN.match(base or "") is not None, "archive_name_invalid")

    destination = root / base
    if destination.exists() or destination.is_symlink():
        require(not exact_name, "archive_destination_exists")
        base = f"{base}-{_stamp()}"
        destination = root / base
    require(not destination.exists() and not destination.is_symlink(), "archive_destination_exists")

    rows, gaps, observations = [], [], []
    payload = report.encode("utf-8") if isinstance(report, str) else report
    # Every target is validated before the directory exists: a rejected path must not leave a
    # half-built archive that a later retry then reads as `archive_destination_exists`.
    planned = [(REPORT, payload)] + [
        (relative_target(item["target"]), Path(str(item["source"]))) for item in files]
    targets = [target for target, _ in planned]
    require(len(set(targets)) == len(targets), "archive_target_duplicate")

    os.mkdir(destination, 0o700)
    fsync_dir(root)

    for target, raw in planned:
        if isinstance(raw, Path):
            try:
                raw = path(str(raw)).read_bytes()
            except FileNotFoundError:
                gaps.append({"path": target, "source": str(raw), "reason": "source_missing"})
                continue
        resolved = destination / target
        _write_file(resolved, raw)
        rows.append({"path": target, "sha256": digest(raw), "bytes": len(raw)})
        observations.append((resolved, rows[-1]["sha256"]))
    manifest = {
        "schema_version": SCHEMA_VERSION,
        "kind": "delivery_evidence_archive",
        "name": base,
        "issue": issue,
        "trial": trial,
        "worktree": worktree,
        "members": list(members or []),
        "created_at": now(),
        "files": rows,
        "gaps": gaps,
    }
    publish_new(destination / MANIFEST, canonical(manifest))
    manifest_sha256 = digest(canonical(manifest))
    entry = {
        "schema_version": SCHEMA_VERSION,
        "kind": "archive",
        "name": base,
        "issue": issue,
        "trial": trial,
        "worktree": worktree,
        "members": list(members or []),
        "path": str(destination),
        "created_at": manifest["created_at"],
        "manifest_sha256": manifest_sha256,
        "file_count": len(rows),
        "gap_count": len(gaps),
    }
    _append(root, entry)

    # Read-back contract: re-read the copies and recompute the digests. Deliberately no global
    # `sync` in front of this — on an NFS4 workspace it can sit in `D` state and the check then
    # never runs, which breaks the evidence chain at its last step. The index line was already
    # read back under the append lock.
    require(digest((destination / MANIFEST).read_bytes()) == manifest_sha256,
            "archive_readback_changed")
    for resolved, expected in observations:
        require(digest(resolved.read_bytes()) == expected, "archive_readback_changed")
    for gap in gaps:
        require(not (destination / gap["path"]).exists(), "archive_readback_changed")

    return {"ok": True, "state": ARCHIVED, "name": base, "path": str(destination),
            "manifest_sha256": manifest_sha256, "file_count": len(rows),
            "gap_count": len(gaps), "comment": comment_for(entry)}


def declare_none(root, *, issue=None, worktree=None, trial=None, reason):
    """Record "this delivery has no evidence archive", with the reason, as a queryable value."""
    root = root_directory(root)
    require((issue is None) != (trial is None), "archive_key_invalid")
    if issue is not None:
        worktree = stored_worktree(worktree)
    elif worktree is not None:
        worktree = stored_worktree(worktree)
    # The reason lives inside parentheses in the comment value, so it cannot contain them; 200
    # characters keeps one decision on one readable line.
    require(isinstance(reason, str) and 0 < len(reason) <= 200
            and not re.search(r"[()\n]", reason), "archive_none_reason_invalid")
    if issue is not None:
        require(type(issue) is int and issue > 0, "archive_issue_invalid")
    else:
        require(isinstance(trial, str) and trial.strip(), "archive_trial_invalid")
    entry = {"schema_version": SCHEMA_VERSION, "kind": "none", "issue": issue,
             "trial": trial, "worktree": worktree, "created_at": now(), "reason": reason}
    _append(root, entry)
    return {"ok": True, "state": NONE, "reason": reason, "comment": comment_for(entry)}


def lookup(root, *, issue=None, worktree=None, trial=None):
    """Reverse lookup by issue number, trial id or worktree selector; never by directory name.

    Returns the four distinct states rather than a bare path: `unknown` (nothing declared) and
    `none` (declared absent) are different facts, and `unverified` (declared, no longer matching)
    must not read as either.
    """
    root = root_directory(root)
    require(issue is not None or worktree is not None or trial is not None,
            "archive_lookup_key_required")
    if worktree is not None:
        worktree_selector(worktree)
    rows, tail_incomplete = _read_index(root)
    matched = [row for row in rows if _matches(row, issue, worktree, trial)]
    archived, unverified, declared_none = [], [], []
    for row in matched:
        if row["kind"] == "none":
            declared_none.append({"comment": comment_for(row), "reason": row["reason"],
                                  "created_at": row["created_at"]})
            continue
        state, problem = _verify_entry(row)
        record = {"name": row["name"], "path": row["path"],
                  "created_at": row["created_at"], "manifest_sha256": row["manifest_sha256"]}
        if state == ARCHIVED:
            archived.append(record)
        else:
            unverified.append(dict(record, reason=problem))
    if unverified or tail_incomplete:
        state = UNVERIFIED
    elif archived:
        state = ARCHIVED
    elif declared_none:
        state = NONE
    else:
        state = UNKNOWN
    return {"ok": state != UNKNOWN, "state": state, "archived": archived,
            "unverified": unverified, "none": declared_none,
            "tail_incomplete": tail_incomplete}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = parser.add_subparsers(dest="command", required=True)

    created = sub.add_parser("create", help="create and register one evidence archive directory")
    created.add_argument("--root", required=True, help="archive root (deployment input)")
    created.add_argument("--issue", required=True, type=int)
    created.add_argument("--title", required=True)
    created.add_argument("--name", help="explicit name (validated); default: derived from --title")
    created.add_argument("--worktree", required=True, help="<repoId>::<path>")
    created.add_argument("--report", required=True, help="delivery report file")
    created.add_argument("--file", action="append", default=[], metavar="SOURCE::TARGET")

    declared = sub.add_parser("none", help="declare that this delivery has no evidence archive")
    declared.add_argument("--root", required=True)
    declared.add_argument("--issue", required=True, type=int)
    declared.add_argument("--worktree", required=True)
    declared.add_argument("--reason", required=True)

    query = sub.add_parser("lookup",
                           help="find the archive directory of an issue, worktree or trial")
    query.add_argument("--root", required=True)
    key = query.add_mutually_exclusive_group(required=True)
    key.add_argument("--issue", type=int, help="issue number of an issue-backed delivery")
    key.add_argument("--worktree", help="<repoId>::<path> of a worktree-selector archive")
    key.add_argument("--trial", help="trial id of a Peer trial archive")

    args = parser.parse_args(argv)
    try:
        if args.command == "create":
            files = []
            for item in args.file:
                require("::" in item, "archive_file_pair_invalid")
                source, target = item.split("::", 1)
                files.append({"source": source, "target": target})
            result = create(args.root, issue=args.issue, title=args.title,
                            worktree=args.worktree,
                            report=Path(args.report).read_text(encoding="utf-8"),
                            files=files, name=args.name)
        elif args.command == "none":
            result = declare_none(args.root, issue=args.issue, worktree=args.worktree,
                                  reason=args.reason)
        else:
            result = lookup(args.root, issue=args.issue, worktree=args.worktree,
                            trial=args.trial)
    except (ValueError, OSError) as error:
        print(canonical({"ok": False, "error": str(error)}).decode(), file=sys.stderr)
        return 2
    print(canonical(result).decode())
    return {ARCHIVED: 0, NONE: 0, UNVERIFIED: 3, UNKNOWN: 4}[result["state"]]


if __name__ == "__main__":
    raise SystemExit(main())
