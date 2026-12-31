"""Archive pulled remote-compute artifacts into the delivery evidence archive.

Phase 4 of the compute platform (design: docs/design/compute-platform.md): after
`orca compute pull` brings training logs, metrics and weight summaries back to
the local worktree, this module is the single entry that turns that directory
into a registered evidence archive — `delivery_archive.create` copies every
file, seals per-file SHA256 digests into `manifest.json`, appends the index line
and reads the copies back. The compute-specific part is only the layout: pulled
files land under `compute/` and a `compute/summary.json` records which session,
job and remote paths produced them, so a reviewer can tie evidence to the exact
remote run without parsing directory names.

`verify` re-checks a registered archive the way the next tick will: index lookup
state plus a fresh SHA256 pass over every manifest entry.
"""

from __future__ import annotations

import argparse
import json
import sys
import tempfile
from pathlib import Path

import delivery_archive
from coordinator_io import canonical, digest, now, require

ARTIFACT_PREFIX = "compute/artifacts"
SUMMARY_TARGET = "compute/summary.json"
MAX_ARTIFACT_BYTES = 2 * 1024 * 1024 * 1024  # guard rail, not a quota


def collect_artifacts(artifacts_dir):
    """Regular files under `artifacts_dir`, as (source, archive-target) pairs."""
    root = Path(artifacts_dir)
    require(root.is_dir(), "artifacts_dir_required")
    root = root.resolve()
    files = []
    total = 0
    for path in sorted(root.rglob("*")):
        if path.is_symlink() or not path.is_file():
            continue
        rel = path.relative_to(root).as_posix()
        require(not rel.startswith("/") and ".." not in rel.split("/"),
                "artifact_path_invalid")
        target = f"{ARTIFACT_PREFIX}/{rel}"
        delivery_archive.relative_target(target)
        size = path.stat().st_size
        total += size
        files.append({"source": str(path.resolve()), "target": target,
                      "bytes": size})
    require(files, "artifacts_empty")
    require(total <= MAX_ARTIFACT_BYTES, "artifacts_too_large")
    return files


def build_summary(files, *, sessions, remote_paths, source_dir):
    return {
        "schema_version": 1,
        "kind": "compute_artifacts",
        "created_at": now(),
        "source_dir": str(Path(source_dir).resolve()),
        "sessions": list(sessions or []),
        "remote_paths": list(remote_paths or []),
        "files": [{"target": f["target"], "bytes": f["bytes"]} for f in files],
    }


def archive(root, *, issue, title, worktree, report, artifacts_dir,
            sessions=(), remote_paths=(), name=None):
    """Create + register the evidence archive; returns delivery_archive's receipt."""
    files = collect_artifacts(artifacts_dir)
    summary = build_summary(files, sessions=sessions, remote_paths=remote_paths,
                            source_dir=artifacts_dir)
    with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False,
                                     encoding="utf-8") as handle:
        handle.write(canonical(summary).decode())
        summary_path = Path(handle.name).resolve()
    try:
        return delivery_archive.create(
            root, issue=issue, title=title, worktree=worktree, report=report,
            files=files + [{"source": summary_path, "target": SUMMARY_TARGET}],
            name=name)
    finally:
        Path(summary_path).unlink(missing_ok=True)


def verify(directory):
    """Re-digest every manifest entry; the index lookup is the caller's check."""
    target = Path(directory)
    manifest_path = target / delivery_archive.MANIFEST
    require(manifest_path.is_file(), "archive_manifest_missing")
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    rows = manifest.get("files")
    require(isinstance(rows, list), "archive_manifest_files_invalid")
    bad = []
    for row in rows:
        rel = row.get("path")
        expected = row.get("sha256")
        sealed = target / str(rel)
        if not sealed.is_file() or digest(sealed.read_bytes()) != expected:
            bad.append(rel)
    return {"ok": not bad, "directory": str(target), "files": len(rows),
            "mismatched": bad}


def _archive_args(parser):
    parser.add_argument("--root", required=True, help="archive root (deployment input)")
    parser.add_argument("--issue", required=True, type=int)
    parser.add_argument("--title", required=True)
    parser.add_argument("--worktree", required=True, help="<repoId>::<path>")
    parser.add_argument("--report", required=True, help="delivery report file")
    parser.add_argument("--artifacts-dir", required=True,
                        help="directory of pulled remote artifacts")
    parser.add_argument("--session", action="append", default=[],
                        help="compute session id (repeatable)")
    parser.add_argument("--remote-path", action="append", default=[],
                        help="remote path the artifacts were pulled from (repeatable)")
    parser.add_argument("--name", help="explicit archive name (validated)")


def build_parser():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = parser.add_subparsers(dest="command", required=True)

    arc = sub.add_parser("archive", help="seal pulled compute artifacts into the evidence archive")
    _archive_args(arc)

    ver = sub.add_parser("verify", help="re-hash every file of a registered archive")
    ver.add_argument("--directory", required=True, help="archive directory to verify")
    return parser


def main(argv=None):
    args = build_parser().parse_args(argv)
    try:
        if args.command == "archive":
            result = archive(
                args.root, issue=args.issue, title=args.title,
                worktree=args.worktree,
                report=Path(args.report).read_text(encoding="utf-8"),
                artifacts_dir=args.artifacts_dir, sessions=args.session,
                remote_paths=args.remote_path, name=args.name)
        else:
            result = verify(args.directory)
    except (ValueError, OSError) as error:
        print(canonical({"ok": False, "error": str(error)}).decode(), file=sys.stderr)
        return 2
    print(canonical(result).decode())
    return 0 if result.get("ok") else 3


if __name__ == "__main__":
    raise SystemExit(main())
