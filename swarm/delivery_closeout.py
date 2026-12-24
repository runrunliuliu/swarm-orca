"""Record a delivery verification, archive the evidence, prove the read-back.

This is the deterministic tail of worktree-delivery §5 compiled into one entry
point (SWM §5.2 pilot, issue #233). Three steps used to be assembled by hand
from prose: writing the verification record, calling `delivery_archive.py
create`, and re-reading the copies to recompute their digests. The judgement —
whether the change is correct, whether the archive root is the right one, what
the report says — stays with the caller and the skill; everything below is a
check or a write with a fixed shape.

Two subcommands write or archive; a third only reads (issue #510):

  * `record` — turn a finished test run into a `verification.json` record. The
    log's SHA256 is computed here, never typed by hand, and the record is
    validated by `auto_evolve_evidence.validate_verification` before it is
    written. `--dry-run` prints the would-be file and writes nothing.
  * `closeout` — validate every supplied verification record, require a passing
    record for the worktree's *current* HEAD bound to the same worktree
    selector, archive the records **with the logs they reference** (a missing
    or changed log blocks; it is never a recorded gap), rewrite each archived
    record's `log.path` to the sealed copy inside the archive, create the
    archive through `delivery_archive.create`, then re-validate every archived
    record and log digest and confirm the index lookup still reports
    `archived`. `--dry-run` runs every read-only check and reports the plan
    without creating anything.
  * `check` — the read-only reuse judgement worktree-delivery §2 makes before
    re-running pre-merge tests: every record must be bound to the worktree's
    current HEAD, the tree must be clean, every run must have passed and every
    cited log must still hash to its recorded digest. `data.reusable` is the
    answer; `data.reasons` lists every failed check, so any drift, dirty tree,
    failed record or tampered log fails closed instead of being argued away.

Exit codes: 0 completed (including `already_archived` and a passing dry-run),
1 a business check blocked the step (missing/tampered log, stale HEAD, failed
verification, unverified or conflicting archive state), 2 a contract or
parameter error — including argparse usage errors, which still emit the fixed
envelope on stderr. `--json` is accepted for contract symmetry; the output is
always the fixed envelope `{ok, status, summary, data, errors, next_actions}`.
"""

from __future__ import annotations

import argparse
import fcntl
import json
import os
import re
import subprocess
import sys
import tempfile
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path

import auto_evolve_evidence as evidence
import delivery_archive
from auto_evolve_lifecycle import LifecycleError
from coordinator_io import canonical, digest, replace_json

HEAD_SHA_LENGTH = 40
VERIFICATION_TARGET = "verification.json"
LOGS_PREFIX = "logs/"
NAME_STAMP_ATTEMPTS = 5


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


def _emit(result, stream=None):
    (stream or sys.stdout).write(canonical(result).decode() + "\n")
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


@contextmanager
def _append_lock(out):
    """Serialize read-append-write on one verification file across processes.

    Without it two concurrent `record` runs read the same list and the second `replace_json`
    drops the first record — possibly the failing one.
    """
    lock_path = out.parent / ("." + out.name + ".lock")
    fd = os.open(lock_path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        try:
            fcntl.flock(fd, fcntl.LOCK_UN)
        finally:
            os.close(fd)


def _read_existing_records(out):
    if not out.exists():
        return []
    existing = _read_json_file(out, "verification_out_unreadable")
    if not isinstance(existing, list):
        raise ValueError("verification_out_not_a_list")
    return existing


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
            try:
                records.append(evidence.validate_verification(item))
            except LifecycleError as error:
                # A record whose cited log is gone or changed is a business block, not a
                # parameter error: the caller must re-run the tests, not fix their flags.
                _blocked(error.code, error.detail)
    if not records:
        _blocked("verification_missing", "no verification records supplied")
    return records


def _latest_for_head(records, head):
    """The newest record for `head` by `finishedAt`, not by file order.

    Appending an older passing record after a newer failure must not hide the failure; equal
    timestamps keep the later-supplied record.
    """
    matching = [record for record in records if record["headSha"] == head]
    if not matching:
        return None
    return max(enumerate(matching), key=lambda pair: (pair[1]["finishedAt"], pair[0]))[1]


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


def _archived_entry_valid(entry, head):
    """An earlier archive counts as this delivery's only if the whole archive still verifies.

    `passed`/`headSha` alone are not enough: the manifest must still hash to the digest the
    index registered (a record edited inside the archive leaves manifest.json unchanged), a
    record whose `log.path` escapes the archive directory — lexically or through a symlink —
    or whose sealed log bytes no longer hash to the recorded digest is a corrupt archive.
    None of those may satisfy the repeat check and be reported as `already_archived`.
    """
    base = Path(entry["path"])
    manifest_path = base / delivery_archive.MANIFEST
    try:
        if not manifest_path.is_file():
            return False
        raw = manifest_path.read_bytes()
        if digest(raw) != entry["manifest_sha256"]:
            return False
        manifest = json.loads(raw.decode("utf-8"))
        for row in manifest.get("files", []):
            # manifest rows include report.md and manifest.json itself, which `relative_target`
            # reserves; the row only needs to name a plain path inside this directory.
            name = row["path"]
            if (not isinstance(name, str) or not name or name.startswith("/")
                    or any(part in (".", "..", "") for part in name.split("/"))):
                return False
            target = base / name
            if not target.is_file() or digest(target.read_bytes()) != row["sha256"]:
                return False
    except (OSError, ValueError, KeyError, TypeError):
        return False
    records = _archived_verification(entry["path"])
    if not records:
        return False
    resolved_base = base.resolve()
    matched = False
    for record in records:
        try:
            normalized = evidence.validate_verification(record)
        except LifecycleError:
            return False
        log = normalized.get("log")
        if not isinstance(log, dict):
            return False
        log_path = Path(log["path"])
        if not log_path.is_absolute() or not log_path.is_relative_to(base):
            return False
        try:
            if not log_path.resolve().is_relative_to(resolved_base):
                return False
        except OSError:
            return False
        if normalized["headSha"] == head and normalized["passed"] is True:
            matched = True
    return matched


def _already_archived(root, issue, worktree, head):
    """A repeat run finds its own earlier archive — same issue, same worktree, same HEAD.

    Another delivery's archive for the same issue (different worktree selector or a
    different verified head) is not this run's archive and must not satisfy the check.
    """
    found = delivery_archive.lookup(str(root), issue=issue, worktree=worktree)
    if found["state"] == delivery_archive.UNVERIFIED:
        _blocked("archive_unverified", found["unverified"] or found["archived"])
    for entry in found["archived"]:
        if _archived_entry_valid(entry, head):
            return {"name": entry["name"], "path": entry["path"],
                    "created_at": entry["created_at"],
                    "manifest_sha256": entry["manifest_sha256"]}
    return None


def _archive_name(root, issue, title):
    """The directory name `create` will use, predicted so archived paths can point inside it.

    `delivery_archive.create` appends a UTC stamp when the base name is taken; predicting
    the same stamp keeps `log.path` honest. A name that is still taken after a few future
    stamps is a conflict, not something to silently re-stamp past.
    """
    base = delivery_archive.name_for(issue, title)
    if not (Path(root) / base).exists() and not (Path(root) / base).is_symlink():
        return base
    now = datetime.now(timezone.utc)
    for offset in range(NAME_STAMP_ATTEMPTS):
        candidate = f"{base}-{(now + timedelta(seconds=offset)).strftime('%Y%m%dT%H%M%SZ')}"
        if not (Path(root) / candidate).exists() and not (Path(root) / candidate).is_symlink():
            return candidate
    _blocked("archive_name_conflict", base)


def _log_plan(records):
    """Unique verification logs as `(sha256, source path, archive target)` rows.

    The log a record cites is a required archive artifact: a missing source or a digest
    that no longer matches the record blocks the whole closeout — it is never downgraded
    to a manifest gap. Targets are content-addressed enough to stay stable (`logs/<name>`,
    digest-prefixed only when two different logs share a basename).
    """
    unique = {}
    for record in records:
        log = record.get("log")
        if not isinstance(log, dict) or not log.get("sha256"):
            _blocked("verification_log_missing", record.get("headSha"))
        unique.setdefault(log["sha256"], {"sha256": log["sha256"],
                                          "sources": set()})["sources"].add(
            str(Path(log["path"]).resolve()))
    basenames = {}
    for sha, item in unique.items():
        for source in item["sources"]:
            basenames.setdefault(Path(source).name, set()).add(sha)
    plan = []
    for sha, item in sorted(unique.items()):
        sources = sorted(item["sources"])
        source = sources[0]
        basename = Path(source).name
        if len(basenames[basename]) == 1:
            target = f"{LOGS_PREFIX}{basename}"
        else:
            target = f"{LOGS_PREFIX}{sha[:16]}-{basename}"
        plan.append({"sha256": sha, "source": source, "target": target,
                     "sources": sources})
    return plan


def _check_log_sources(plan):
    """Every cited log must still exist and still hash to the recorded digest."""
    for item in plan:
        target = Path(item["source"])
        if not target.is_file():
            _blocked("verification_log_missing", item["source"])
        if target.stat().st_size > evidence.LOG_DIGEST_LIMIT:
            _blocked("verification_log_too_large", item["source"])
        if digest(target.read_bytes()) != item["sha256"]:
            _blocked("verification_log_changed", item["source"])


def _rewrite_records(records, destination, plan):
    """Point each archived record's `log.path` at the sealed copy inside the archive."""
    targets = {item["sha256"]: str(Path(destination) / item["target"]) for item in plan}
    rewritten = []
    for record in records:
        updated = dict(record)
        updated["log"] = {"path": targets[record["log"]["sha256"]],
                          "sha256": record["log"]["sha256"]}
        rewritten.append(updated)
    return rewritten


def _verification_bytes(records):
    return canonical(records)


def _plan_files(report_path, verification_bytes, log_plan, extra_pairs):
    """`(target, bytes)` rows plus gap rows for `--file` extras only."""
    targets = [(delivery_archive.REPORT, Path(report_path).read_bytes()),
               (VERIFICATION_TARGET, verification_bytes)]
    targets += [(item["target"], Path(item["source"]).read_bytes())
                for item in log_plan]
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


def _dry_run_plan(root, name, report_path, records, log_plan, extra_pairs):
    destination = Path(root) / name
    rewritten = _rewrite_records(records, destination, log_plan)
    targets, gaps = _plan_files(report_path, _verification_bytes(rewritten),
                                log_plan, extra_pairs)
    return {"name": name, "path": str(destination),
            "files": [{"path": target, "sha256": digest(raw), "bytes": len(raw)}
                      for target, raw in targets],
            "gaps": gaps,
            "comment": f"archived: {destination} at <created_at>"}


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
    if not out.parent.is_dir():
        raise ValueError("verification_out_parent_missing")
    if args.dry_run:
        existing = _read_existing_records(out)
        updated = existing + [normalized]
        plan = {"out": str(out), "records": len(updated),
                "appended": normalized, "content": canonical(updated).decode()}
        return _emit(_envelope(True, "planned",
                               f"would append 1 record to {out} ({len(updated)} total)",
                               {"plan": plan},
                               next_actions=[f"re-run without --dry-run to write {out}"]))
    with _append_lock(out):
        updated = _read_existing_records(out) + [normalized]
        replace_json(out, updated)
    return _emit(_envelope(True, "recorded",
                           f"recorded verification for {head[:12]} in {out}",
                           {"record": normalized, "records": len(updated)}))


def _extra_pairs(args):
    pairs = []
    for item in args.file:
        if "::" not in item:
            raise ValueError("archive_file_pair_invalid")
        source, target = item.split("::", 1)
        pairs.append((source, delivery_archive.relative_target(target)))
    if any(target == VERIFICATION_TARGET or target == "logs"
           or target.startswith(LOGS_PREFIX) for _, target in pairs):
        raise ValueError("archive_target_reserved")
    return pairs


def _revalidate_archived(destination):
    """Re-check every archived record and the log it cites, inside the sealed directory."""
    try:
        records = json.loads((Path(destination) / VERIFICATION_TARGET).read_text(
            encoding="utf-8"))
        items = records if isinstance(records, list) else [records]
        for record in items:
            evidence.validate_verification(record)
    except (OSError, json.JSONDecodeError, LifecycleError, ValueError) as error:
        _blocked("archive_readback_unverified",
                 {"path": str(destination), "detail": str(error)})
    return len(items)


def _check_worktree_selector(worktree, repo):
    """The selector's path half must be the checkout whose HEAD is verified.

    Otherwise evidence from one checkout could be registered under another worktree's
    selector, and the archive would point at the wrong workspace.
    """
    recorded = Path(worktree.split("::", 1)[1])
    try:
        same = recorded.resolve() == Path(repo).resolve()
    except OSError:
        same = False
    if not same:
        _blocked("worktree_repo_mismatch",
                 {"worktree": worktree, "repo": str(repo)})


def closeout(args):
    root = delivery_archive.root_directory(args.root)
    worktree = delivery_archive.stored_worktree(args.worktree)
    _check_worktree_selector(worktree, args.repo)
    records = _verification_files(args.verification)
    report_path = Path(args.report)
    if not report_path.is_file():
        raise ValueError("report_file_unreadable")
    extra_pairs = _extra_pairs(args)

    head = _head_sha(args.repo)
    latest = _passed_for_head(records, head)

    prior = _already_archived(root, args.issue, worktree, head)
    if prior is not None:
        return _emit(_envelope(
            True, "already_archived",
            f"evidence for {head[:12]} is already archived at {prior['path']}",
            {"archive": prior, "verification": latest},
            next_actions=["reuse the existing comment value; do not create a second archive"]))

    name = _archive_name(root, args.issue, args.title)
    destination = Path(root) / name
    log_plan = _log_plan(records)
    _check_log_sources(log_plan)
    rewritten = _rewrite_records(records, destination, log_plan)
    verification_bytes = _verification_bytes(rewritten)

    if args.dry_run:
        plan = _dry_run_plan(root, name, report_path, records, log_plan, extra_pairs)
        return _emit(_envelope(
            True, "planned",
            f"would archive {len(plan['files'])} files for issue {args.issue} "
            f"at {plan['path']}",
            {"plan": plan, "verification": latest},
            next_actions=["re-run without --dry-run to create the archive",
                          "write the returned comment value to the worktree comment "
                          "and read it back"]))

    with tempfile.TemporaryDirectory(prefix="delivery-closeout-") as staging:
        stage = Path(staging).resolve()
        stage_verification = stage / VERIFICATION_TARGET
        stage_verification.write_bytes(verification_bytes)
        files = [{"source": str(stage_verification), "target": VERIFICATION_TARGET}]
        # Pin each cited log to a hashed snapshot before create copies it: a source that
        # changes after _check_log_sources must not reach the archive with stale evidence.
        for item in log_plan:
            snapshot = stage / "snapshots" / Path(item["target"]).name
            snapshot.parent.mkdir(parents=True, exist_ok=True)
            raw = Path(item["source"]).read_bytes()
            if digest(raw) != item["sha256"]:
                _blocked("verification_log_changed", item["source"])
            snapshot.write_bytes(raw)
            files.append({"source": str(snapshot), "target": item["target"]})
        files += [{"source": source, "target": target}
                  for source, target in extra_pairs]
        try:
            result = delivery_archive.create(
                str(root), issue=args.issue, title=args.title, name=name,
                worktree=worktree, exact_name=True,
                report=report_path.read_text(encoding="utf-8"), files=files)
        except ValueError as error:
            message = str(error)
            if re.fullmatch(r"[a-z][a-z0-9_]*", message):
                _blocked(message)
            _blocked("archive_failed", message)

    if result["path"] != str(destination):
        _blocked("archive_path_mismatch",
                 {"expected": str(destination), "actual": result["path"]})
    confirmed = delivery_archive.lookup(str(root), issue=args.issue,
                                         worktree=worktree)
    entry = next((row for row in confirmed["archived"]
                  if row["path"] == result["path"]), None)
    if confirmed["state"] != delivery_archive.ARCHIVED or entry is None:
        _blocked("archive_readback_unverified",
                 {"path": result["path"], "state": confirmed["state"]})
    validated = _revalidate_archived(destination)
    return _emit(_envelope(
        True, "archived",
        f"archived {result['file_count']} files for issue {args.issue} at {result['path']}",
        {"archive": {"name": result["name"], "path": result["path"],
                     "manifest_sha256": result["manifest_sha256"],
                     "file_count": result["file_count"],
                     "gap_count": result["gap_count"],
                     "comment": result["comment"]},
         "readback": {"lookup_state": confirmed["state"],
                      "manifest_sha256_verified": True,
                      "records_revalidated": validated},
         "verification": latest},
        next_actions=["write the comment value to the worktree comment and read it back",
                      "declare `archived: none (<reason>)` instead when a later delivery "
                      "produces no evidence"]))


def _porcelain_status(repo):
    """`git status --porcelain` output; any line means the tree is not clean."""
    completed = subprocess.run(
        ["git", "-C", str(repo), "status", "--porcelain"],
        capture_output=True, text=True, timeout=30)
    if completed.returncode != 0:
        _blocked("worktree_status_unreadable", completed.stderr.strip() or str(repo))
    return completed.stdout


def _reason(code, detail=None):
    entry = {"code": code}
    if detail is not None:
        entry["detail"] = detail
    return entry


def check(args):
    """Judge whether a same-HEAD verification.json can replace re-running its commands.

    Read-only and fail-closed: every check that cannot be proven contributes a
    reason, and `reusable` is true only when the reason list is empty. The
    record-level invariants (`passed == (exitCode == 0)`, log digests) are
    already enforced by `validate_verification` inside `_verification_files`;
    what is added here is the binding to *this* worktree's current HEAD, a clean
    tree, and an all-passed file.
    """
    repo = Path(args.repo)
    reasons = []
    head = None
    try:
        head = _head_sha(repo)
    except Blocked as blocked:
        reasons.append(_reason(blocked.code, blocked.detail))
    try:
        porcelain = _porcelain_status(repo)
        dirty = [line for line in porcelain.splitlines() if line.strip()]
        if dirty:
            reasons.append(_reason("worktree_dirty",
                                   {"files": dirty[:50], "count": len(dirty)}))
    except Blocked as blocked:
        reasons.append(_reason(blocked.code, blocked.detail))

    records = []
    try:
        records = _verification_files(args.verification)
    except Blocked as blocked:
        reasons.append(_reason(blocked.code, blocked.detail))
    except ValueError as error:
        reasons.append(_reason("verification_file_unreadable", str(error)))
    else:
        if head is not None:
            recorded = sorted({record["headSha"] for record in records
                               if record["headSha"] != head})
            if recorded:
                reasons.append(_reason("verification_stale",
                                       {"head": head, "recordedHeads": recorded}))
        for record in records:
            if not record["passed"]:
                reasons.append(_reason(
                    "verification_failed",
                    {"headSha": record["headSha"], "exitCode": record["exitCode"],
                     "command": record["command"]}))

    commands = sorted({(record["command"], record["cwd"], record["scope"])
                       for record in records})
    reusable = not reasons
    return _emit(_envelope(
        True, "checked",
        (f"verification is reusable for {head[:12]}: {len(records)} record(s), "
         f"{len(commands)} command(s) covered" if reusable else
         f"verification is not reusable: {len(reasons)} reason(s)"),
        {"reusable": reusable, "head": head, "records": len(records),
         "commands": [{"command": command, "cwd": cwd, "scope": scope}
                      for command, cwd, scope in commands],
         "reasons": reasons},
        next_actions=([] if reusable else
                      ["re-run the covered commands and rewrite verification.json",
                       "read data.reasons for every failed check"])))


class _Parser(argparse.ArgumentParser):
    """Usage errors keep the fixed envelope on stderr instead of argparse's text."""

    def error(self, message):
        detail = {"code": "usage_error", "detail": message}
        _emit(_envelope(False, "error", f"usage_error: {message}", errors=[detail]),
              stream=sys.stderr)
        raise SystemExit(2)


def build_parser():
    parser = _Parser(
        description="Record a delivery verification, archive its evidence, prove the read-back.")
    parser.add_argument("--json", action="store_true",
                        help="accepted for contract symmetry; output is always the fixed JSON envelope")
    sub = parser.add_subparsers(dest="command", required=True, parser_class=_Parser)

    rec = sub.add_parser("record", help="write a verification.json record for one finished run")
    rec.add_argument("--json", action="store_true",
                     help="accepted for contract symmetry; output is always JSON")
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
    arc.add_argument("--json", action="store_true",
                     help="accepted for contract symmetry; output is always JSON")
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

    chk = sub.add_parser(
        "check", help="read-only: may a same-HEAD verification.json replace re-running its commands")
    chk.add_argument("--json", action="store_true",
                     help="accepted for contract symmetry; output is always the fixed JSON envelope")
    chk.add_argument("--repo", required=True,
                     help="worktree path whose HEAD and cleanliness are checked")
    chk.add_argument("--verification", action="append", required=True,
                     help="verification.json file; repeatable, records are merged")
    chk.set_defaults(func=check)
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
        return _emit(_envelope(False, "error", str(error),
                               errors=[{"code": error.code, "detail": error.detail}]))
    except (ValueError, OSError, subprocess.SubprocessError) as error:
        return _emit(_envelope(False, "error", str(error),
                               errors=[{"code": "contract_error", "detail": str(error)}]))


if __name__ == "__main__":
    raise SystemExit(main())
