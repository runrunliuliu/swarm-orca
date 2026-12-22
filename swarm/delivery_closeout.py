"""Record a delivery verification, archive the evidence, prove the read-back.

This is the deterministic tail of worktree-delivery §5 compiled into one entry
point (SWM §5.2 pilot, issue #233). Three steps used to be assembled by hand
from prose: writing the verification record, calling `delivery_archive.py
create`, and re-reading the copies to recompute their digests. The judgement —
whether the change is correct, whether the archive root is the right one, what
the report says — stays with the caller and the skill; everything below is a
check or a write with a fixed shape.

Two subcommands, one write boundary each:

  * `record` — turn a finished test run into a `verification.json` record. The
    log's SHA256 is computed here, never typed by hand, and the record is
    validated by `auto_evolve_evidence.validate_verification` before it is
    written. `--dry-run` prints the would-be file and writes nothing.
  * `closeout` — validate every supplied verification record, require a passing
    record for the worktree's *current* HEAD, then create the evidence archive
    through `delivery_archive.create` (which seals the manifest and reads the
    copies back) and confirm the index lookup still reports `archived`.
    `--dry-run` runs every read-only check and reports the planned targets
    without creating anything.

Exit codes: 0 completed (including `already_archived` and a passing dry-run),
1 a business check blocked the step (missing/tampered log, stale HEAD, failed
verification, unverified or conflicting archive state), 2 a contract or
parameter error. `--json` is accepted for contract symmetry; the output is
always the fixed envelope `{ok, status, summary, data, errors, next_actions}`.
"""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path

import auto_evolve_evidence as evidence
import delivery_archive
from auto_evolve_lifecycle import LifecycleError
from coordinator_io import canonical, digest, replace_json

HEAD_SHA_LENGTH = 40
VERIFICATION_TARGET = "verification.json"


class Blocked(Exception):
    """A business check refused the step; carries the machine-readable code."""

    def __init__(self, code, detail=None):
        super().__init__(code)
        self.code = code
        self.detail = detail


def _blocked(code, detail=None):
    raise Blocked(code, detail)


def _envelope(ok, status, summary, data=None, errors=None, next_actions=None):
    return {"ok": ok, "status": status, "summary": summary,
            "data": data or {}, "errors": errors or [],
            "next_actions": next_actions or []}


def _emit(result):
    sys.stdout.write(canonical(result).decode() + "\n")
    return 0 if result["ok"] else (1 if result["status"] == "blocked" else 2)


def _head_sha(repo):
    """The worktree's current HEAD; the freshness anchor every record is checked against."""
    completed = subprocess.run(
        ["git", "-C", str(repo), "rev-parse", "HEAD"],
        capture_output=True, text=True, timeout=30)
    if completed.returncode != 0:
        _blocked("head_unreadable", completed.stderr.strip() or str(repo))
    head = completed.stdout.strip()
    if len(head) != HEAD_SHA_LENGTH or any(c not in "0123456789abcdef" for c in head):
        _blocked("head_unreadable", head)
    return head


def _timestamp(value, field):
    """Epoch milliseconds, or an ISO-8601 timestamp; both normalize to milliseconds."""
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return int(value)
    if isinstance(value, str):
        text = value.strip()
        try:
            return int(float(text))
        except ValueError:
            pass
        try:
            parsed = datetime.fromisoformat(text.replace("Z", "+00:00"))
        except ValueError:
            _blocked("timestamp_invalid", f"{field}={value!r}")
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=timezone.utc)
        return int(parsed.timestamp() * 1000)
    _blocked("timestamp_invalid", f"{field}={value!r}")


def _log_digest(log_path):
    target = Path(log_path)
    if not target.is_file():
        _blocked("verification_log_missing", str(log_path))
    if target.stat().st_size > evidence.LOG_DIGEST_LIMIT:
        _blocked("verification_log_too_large", str(log_path))
    return digest(target.read_bytes())


def _read_json_file(file_path, code):
    target = Path(file_path)
    if not target.is_file():
        raise ValueError(code)
    try:
        return json.loads(target.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        raise ValueError(f"{code}:{error}") from error


def _verification_files(paths):
    """Every --verification file, each a record object or a list of them, flattened."""
    records = []
    for file_path in paths:
        value = _read_json_file(file_path, "verification_file_unreadable")
        items = value if isinstance(value, list) else [value]
        for item in items:
            records.append(evidence.validate_verification(item))
    if not records:
        _blocked("verification_missing", "no verification records supplied")
    return records


def _latest_for_head(records, head):
    matching = [record for record in records if record["headSha"] == head]
    return matching[-1] if matching else None


def _passed_for_head(records, head):
    """The newest record for `head` must exist and have passed; anything else blocks."""
    latest = _latest_for_head(records, head)
    if latest is None:
        others = sorted({record["headSha"] for record in records})
        _blocked("verification_stale" if others else "verification_missing",
                 {"head": head, "recordedHeads": others})
    if not latest["passed"]:
        _blocked("verification_failed",
                 {"head": head, "exitCode": latest["exitCode"],
                  "command": latest["command"]})
    return latest


def _archived_verification(directory):
    target = Path(directory) / VERIFICATION_TARGET
    if not target.is_file():
        return []
    try:
        value = json.loads(target.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return []
    items = value if isinstance(value, list) else [value]
    return [item for item in items if isinstance(item, dict)]


def _already_archived(root, issue, head):
    """A repeat run finds its own earlier archive instead of opening a second one."""
    found = delivery_archive.lookup(str(root), issue=issue)
    if found["state"] == delivery_archive.UNVERIFIED:
        _blocked("archive_unverified", found["unverified"] or found["archived"])
    for entry in found["archived"]:
        for record in _archived_verification(entry["path"]):
            if record.get("headSha") == head and record.get("passed") is True:
                return {"name": entry["name"], "path": entry["path"],
                        "created_at": entry["created_at"],
                        "manifest_sha256": entry["manifest_sha256"]}
    return None


def _plan_targets(report_path, records, extra_pairs):
    """`(target, bytes)` rows plus gap rows, mirroring what `delivery_archive.create` seals."""
    targets = [(delivery_archive.REPORT, Path(report_path).read_bytes()),
               (VERIFICATION_TARGET, canonical(records))]
    gaps = []
    for source, target in extra_pairs:
        candidate = Path(source)
        if candidate.is_file():
            targets.append((target, candidate.read_bytes()))
        else:
            gaps.append({"path": target, "source": str(candidate),
                         "reason": "source_missing"})
    names = [target for target, _ in targets]
    if len(set(names)) != len(names):
        _blocked("archive_target_duplicate", names)
    return targets, gaps


def _dry_run_plan(root, issue, title, report_path, records, extra_pairs):
    base = delivery_archive.name_for(issue, title)
    collided = (Path(root) / base).exists() or (Path(root) / base).is_symlink()
    targets, gaps = _plan_targets(report_path, records, extra_pairs)
    return {"name": base + ("-<utc-stamp>" if collided else ""),
            "collision": collided,
            "files": [{"path": target, "sha256": digest(raw), "bytes": len(raw)}
                      for target, raw in targets],
            "gaps": gaps,
            "comment": f"archived: {Path(root) / base} at <created_at>"}


def record(args):
    repo = Path(args.repo) if args.repo else None
    head = args.head_sha or (_head_sha(repo) if repo else None)
    if head is None:
        raise ValueError("record_requires_repo_or_head_sha")
    if not (len(head) == HEAD_SHA_LENGTH
            and all(c in "0123456789abcdef" for c in head)):
        raise ValueError("head_sha_invalid")
    log_sha = _log_digest(args.log)
    value = {"command": args.command, "cwd": args.cwd,
             "startedAt": _timestamp(args.started_at, "started-at"),
             "finishedAt": _timestamp(args.finished_at, "finished-at"),
             "exitCode": args.exit_code, "passed": args.exit_code == 0,
             "headSha": head,
             "log": {"path": str(Path(args.log).resolve()), "sha256": log_sha},
             "scope": args.scope}
    normalized = evidence.validate_verification(value)
    out = Path(args.out)
    if out.exists():
        existing = _read_json_file(out, "verification_out_unreadable")
        if not isinstance(existing, list):
            raise ValueError("verification_out_not_a_list")
    else:
        if not out.parent.is_dir():
            raise ValueError("verification_out_parent_missing")
        existing = []
    updated = existing + [normalized]
    plan = {"out": str(out), "records": len(updated),
            "appended": normalized, "content": canonical(updated).decode()}
    if args.dry_run:
        return _emit(_envelope(True, "planned",
                               f"would append 1 record to {out} ({len(updated)} total)",
                               {"plan": plan},
                               next_actions=[f"re-run without --dry-run to write {out}"]))
    replace_json(out, updated)
    return _emit(_envelope(True, "recorded",
                           f"recorded verification for {head[:12]} in {out}",
                           {"record": normalized, "records": len(updated)}))


def closeout(args):
    root = delivery_archive.root_directory(args.root)
    records = _verification_files(args.verification)
    report_path = Path(args.report)
    if not report_path.is_file():
        raise ValueError("report_file_unreadable")
    extra_pairs = []
    for item in args.file:
        if "::" not in item:
            raise ValueError("archive_file_pair_invalid")
        source, target = item.split("::", 1)
        extra_pairs.append((source, delivery_archive.relative_target(target)))
    if any(target == VERIFICATION_TARGET for _, target in extra_pairs):
        raise ValueError("archive_target_reserved")

    head = _head_sha(args.repo)
    latest = _passed_for_head(records, head)

    prior = _already_archived(root, args.issue, head)
    if prior is not None:
        return _emit(_envelope(
            True, "already_archived",
            f"evidence for {head[:12]} is already archived at {prior['path']}",
            {"archive": prior, "verification": latest},
            next_actions=["reuse the existing comment value; do not create a second archive"]))

    if args.dry_run:
        plan = _dry_run_plan(root, args.issue, args.title, report_path,
                             records, extra_pairs)
        return _emit(_envelope(
            True, "planned",
            f"would archive {len(plan['files'])} files for issue {args.issue} "
            f"at {Path(root) / plan['name']}",
            {"plan": plan, "verification": latest},
            next_actions=["re-run without --dry-run to create the archive",
                          "write the returned comment value to the worktree comment "
                          "and read it back"]))

    with tempfile.TemporaryDirectory(prefix="delivery-closeout-") as staging:
        stage = Path(staging).resolve() / VERIFICATION_TARGET
        stage.write_bytes(canonical(records))
        files = [{"source": str(stage), "target": VERIFICATION_TARGET}]
        files += [{"source": source, "target": target}
                  for source, target in extra_pairs]
        try:
            result = delivery_archive.create(
                str(root), issue=args.issue, title=args.title,
                worktree=args.worktree,
                report=report_path.read_text(encoding="utf-8"), files=files)
        except ValueError as error:
            _blocked("archive_failed", str(error))

    confirmed = delivery_archive.lookup(str(root), issue=args.issue)
    entry = next((row for row in confirmed["archived"]
                  if row["path"] == result["path"]), None)
    if confirmed["state"] != delivery_archive.ARCHIVED or entry is None:
        _blocked("archive_readback_unverified",
                 {"path": result["path"], "state": confirmed["state"]})
    return _emit(_envelope(
        True, "archived",
        f"archived {result['file_count']} files for issue {args.issue} at {result['path']}",
        {"archive": {"name": result["name"], "path": result["path"],
                     "manifest_sha256": result["manifest_sha256"],
                     "file_count": result["file_count"],
                     "gap_count": result["gap_count"],
                     "comment": result["comment"]},
         "readback": {"lookup_state": confirmed["state"],
                      "manifest_sha256_verified": True},
         "verification": latest},
        next_actions=["write the comment value to the worktree comment and read it back",
                      "declare `archived: none (<reason>)` instead when a later delivery "
                      "produces no evidence"]))


def build_parser():
    parser = argparse.ArgumentParser(
        description="Record a delivery verification, archive its evidence, prove the read-back.")
    parser.add_argument("--json", action="store_true",
                        help="accepted for contract symmetry; output is always the fixed JSON envelope")
    sub = parser.add_subparsers(dest="command", required=True)

    rec = sub.add_parser("record", help="write a verification.json record for one finished run")
    rec.add_argument("--repo", help="worktree path; HEAD supplies --head-sha when omitted")
    rec.add_argument("--head-sha", help="explicit 40-hex HEAD (alternative to --repo)")
    rec.add_argument("--command", required=True)
    rec.add_argument("--cwd", required=True)
    rec.add_argument("--started-at", required=True,
                     help="epoch milliseconds or ISO-8601")
    rec.add_argument("--finished-at", required=True,
                     help="epoch milliseconds or ISO-8601")
    rec.add_argument("--exit-code", required=True, type=int)
    rec.add_argument("--log", required=True, help="test log file; its SHA256 is computed here")
    rec.add_argument("--scope", default="unknown",
                     choices=("targeted", "full", "unknown"),
                     help="targeted or full suite; unknown stays honest")
    rec.add_argument("--out", required=True, help="verification.json to create or append to")
    rec.add_argument("--dry-run", action="store_true")
    rec.set_defaults(func=record)

    arc = sub.add_parser("closeout",
                         help="validate verifications for HEAD, archive evidence, read back")
    arc.add_argument("--root", required=True, help="archive root (deployment input)")
    arc.add_argument("--issue", required=True, type=int)
    arc.add_argument("--title", required=True, help="issue title; the directory name derives from it")
    arc.add_argument("--worktree", required=True, help="<repoId>::<path> selector")
    arc.add_argument("--repo", required=True, help="worktree path whose HEAD must match")
    arc.add_argument("--report", required=True, help="delivery report file (archived as report.md)")
    arc.add_argument("--verification", action="append", required=True,
                     help="verification.json file; repeatable, records are merged")
    arc.add_argument("--file", action="append", default=[], metavar="SOURCE::TARGET",
                     help="extra evidence file; repeatable")
    arc.add_argument("--dry-run", action="store_true")
    arc.set_defaults(func=closeout)
    return parser


def main(argv=None):
    args = build_parser().parse_args(argv)
    try:
        return args.func(args)
    except Blocked as blocked:
        detail = {"code": blocked.code}
        if blocked.detail is not None:
            detail["detail"] = blocked.detail
        return _emit(_envelope(False, "blocked",
                               f"{blocked.code}: {blocked.detail or ''}".rstrip(": "),
                               errors=[detail]))
    except LifecycleError as error:
        return _emit(_envelope(False, "blocked", str(error),
                               errors=[{"code": error.code, "detail": error.detail}]))
    except (ValueError, OSError, subprocess.SubprocessError) as error:
        return _emit(_envelope(False, "error", str(error),
                               errors=[{"code": "contract_error", "detail": str(error)}]))


if __name__ == "__main__":
    raise SystemExit(main())
