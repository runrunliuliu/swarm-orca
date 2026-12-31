"""Record a delivery verification, archive the evidence, prove the read-back.

This is the deterministic tail of worktree-delivery §5 compiled into one entry
point (SWM §5.2 pilot, issue #233). Three steps used to be assembled by hand
from prose: writing the verification record, calling `delivery_archive.py
create`, and re-reading the copies to recompute their digests. The judgement —
whether the change is correct, whether the archive root is the right one, what
the report says — stays with the caller and the skill; everything below is a
check or a write with a fixed shape.

Two subcommands write or archive; three only read (issue #510 added `check`,
issue #489 added `preflight`/`receipt` — the deterministic halves of
worktree-delivery §1 and §5):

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
    re-running pre-merge tests: records are grouped by
    `(headSha, cwd, command)` and only each group's newest record by
    `finishedAt`/record order decides pass/fail, the tree must be clean, every
    current-head group must have passed and every cited log must still hash to
    its recorded digest. `data.reusable` is the answer; `data.reasons` lists
    every failed check and `data.superseded` names failed records a later
    same-key pass replaced, so any drift, dirty tree, latest failure or
    tampered log fails closed instead of being argued away.
  * `preflight` — the delivery pre-checks of worktree-delivery §1: worktree
    identity (HEAD, branch/detached, optional `--worktree` selector
    cross-check), clean status of the delivery worktree *and* the primary
    checkout, the primary-checkout read-only boundary (the repo itself must be
    a linked worktree), and optional `--base` / `--remote` baseline facts.
    `data.ready` is the answer; `data.reasons` lists every failed check.
  * `receipt` — the closeout verification of worktree-delivery §5: the archive
    index lookup state, a full revalidation of every registered archive
    (manifest digest, sealed file digests, record schemas, in-archive log
    paths, optional `--head` binding), and — when `--terminals-json` or
    `--orca ... --terminal-worktree` supplies the `orca terminal list --json`
    fact — the `totalCount` proof. `data.verified` is the answer;
    `--retain-sessions "<why>"` declares the retained-sessions case instead of
    tripping `sessions_remaining` — including the in-worktree delivery terminal
    a `terminal close --all --exclude-self` deliberately kept alive (#808).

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
    """Every latest record for `head` must have passed; anything else blocks."""
    latest = _latest_for_head(records, head)
    if latest is None:
        others = sorted({record["headSha"] for record in records})
        _blocked("verification_stale" if others else "verification_missing",
                 {"head": head, "recordedHeads": others})
    failed = [record for record in evidence.latest_verification_records(records)
              if record["headSha"] == head and not record["passed"]]
    if failed:
        record = failed[0]
        _blocked("verification_failed",
                 {"head": head, "exitCode": record["exitCode"],
                  "command": record["command"]})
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


def _archived_entry_intact(entry):
    """An archive entry's sealed bytes still verify on their own.

    Returns `(intact, passed_heads)`: `intact` is False when the manifest no longer
    hashes to the digest the index registered (a record edited inside the archive
    leaves manifest.json unchanged), when any sealed file's bytes no longer hash to
    its row, when a record fails `validate_verification`, or when a record's
    `log.path` escapes the archive directory — lexically or through a symlink.
    `passed_heads` collects the `headSha` of every passed record so the caller can
    bind the archive to a specific HEAD.
    """
    base = Path(entry["path"])
    manifest_path = base / delivery_archive.MANIFEST
    passed_heads = set()
    try:
        if not manifest_path.is_file():
            return False, passed_heads
        raw = manifest_path.read_bytes()
        if digest(raw) != entry["manifest_sha256"]:
            return False, passed_heads
        manifest = json.loads(raw.decode("utf-8"))
        for row in manifest.get("files", []):
            # manifest rows include report.md and manifest.json itself, which `relative_target`
            # reserves; the row only needs to name a plain path inside this directory.
            name = row["path"]
            if (not isinstance(name, str) or not name or name.startswith("/")
                    or any(part in (".", "..", "") for part in name.split("/"))):
                return False, passed_heads
            target = base / name
            if not target.is_file() or digest(target.read_bytes()) != row["sha256"]:
                return False, passed_heads
    except (OSError, ValueError, KeyError, TypeError):
        return False, passed_heads
    records = _archived_verification(entry["path"])
    if not records:
        return False, passed_heads
    resolved_base = base.resolve()
    normalized = []
    for record in records:
        try:
            record = evidence.validate_verification(record)
        except LifecycleError:
            return False, passed_heads
        log = record.get("log")
        if not isinstance(log, dict):
            return False, passed_heads
        log_path = Path(log["path"])
        if not log_path.is_absolute() or not log_path.is_relative_to(base):
            return False, passed_heads
        try:
            if not log_path.resolve().is_relative_to(resolved_base):
                return False, passed_heads
        except OSError:
            return False, passed_heads
        normalized.append(record)
    for record in evidence.latest_verification_records(normalized):
        if record["passed"] is True:
            passed_heads.add(record["headSha"])
    return True, passed_heads


def _archived_entry_valid(entry, head):
    """An earlier archive counts as this delivery's only if the whole archive still verifies
    and a passed record is bound to `head`. None of the corrupt states `_archived_entry_intact`
    names may satisfy the repeat check and be reported as `already_archived`.
    """
    intact, passed_heads = _archived_entry_intact(entry)
    return intact and head in passed_heads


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
    return _git(repo, ["status", "--porcelain"], "worktree_status_unreadable")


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
    tree, and the newest record of every `(headSha, cwd, command)` group passing.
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
    covered = []
    superseded = []
    try:
        records = _verification_files(args.verification)
    except Blocked as blocked:
        reasons.append(_reason(blocked.code, blocked.detail))
    except ValueError as error:
        reasons.append(_reason("verification_file_unreadable", str(error)))
    else:
        effective = evidence.latest_verification_records(records)
        superseded = evidence.superseded_verification_failures(records)
        covered = [record for record in effective
                   if head is None or record["headSha"] == head]
        if head is not None:
            recorded = sorted({record["headSha"] for record in records
                               if record["headSha"] != head})
            if recorded:
                reasons.append(_reason("verification_stale",
                                       {"head": head, "recordedHeads": recorded}))
        for record in covered:
            if record.get("log") is None:
                reasons.append(_reason(
                    "verification_log_missing",
                    {"headSha": record["headSha"], "command": record["command"]}))
            if not record["passed"]:
                reasons.append(_reason(
                    "verification_failed",
                    {"headSha": record["headSha"], "exitCode": record["exitCode"],
                     "command": record["command"]}))

    commands = sorted({(record["command"], record["cwd"], record["scope"])
                       for record in covered})
    reusable = not reasons
    return _emit(_envelope(
        True, "checked",
        (f"verification is reusable for {head[:12]}: {len(records)} record(s), "
         f"{len(commands)} command(s) covered" if reusable else
         f"verification is not reusable: {len(reasons)} reason(s)"),
        {"reusable": reusable, "head": head, "records": len(records),
         "commands": [{"command": command, "cwd": cwd, "scope": scope}
                      for command, cwd, scope in commands],
         "superseded": superseded,
         "reasons": reasons},
        next_actions=([] if reusable else
                      ["re-run the covered commands and rewrite verification.json",
                       "read data.reasons for every failed check"])))


def _git(repo, args, code):
    """One read-only git invocation; a non-zero exit is a Blocked carrying `code`."""
    completed = subprocess.run(
        ["git", "-C", str(repo), *args],
        capture_output=True, text=True, timeout=30)
    if completed.returncode != 0:
        _blocked(code, completed.stderr.strip() or str(repo))
    return completed.stdout


def _resolve_git_path(repo, value):
    target = Path(value)
    return target if target.is_absolute() else Path(repo) / target


def _porcelain_dirty(repo, code):
    """(clean, dirty_lines) for one checkout; unreadable status is a Blocked."""
    porcelain = _git(repo, ["status", "--porcelain"], code)
    dirty = [line for line in porcelain.splitlines() if line.strip()]
    return not dirty, dirty


def _primary_checkout(repo):
    """The main worktree's path from `git worktree list --porcelain` (first entry)."""
    listing = _git(repo, ["worktree", "list", "--porcelain"], "worktree_list_unreadable")
    for line in listing.splitlines():
        if line.startswith("worktree "):
            return Path(line[len("worktree "):].strip())
    _blocked("worktree_list_unreadable", str(repo))


def preflight(args):
    """The read-only delivery pre-check worktree-delivery §1 used to assemble by hand.

    Every fact is collected before the verdict: a missing repo short-circuits to one
    reason, anything else contributes its own. `ready` is true only when `reasons` is
    empty — dirty tree, a primary checkout selected as the delivery repo, a dirty
    primary checkout, an unresolvable base or an unreachable remote all fail closed.
    """
    if args.worktree is not None and "::" not in args.worktree:
        raise ValueError("worktree_selector_invalid")
    repo = Path(args.repo)
    reasons, notes = [], []
    facts = {"repo": str(repo), "head": None, "branch": None, "detached": None,
             "worktree": {"clean": None}, "primary": None, "base": None,
             "remote": None, "reasons": reasons, "notes": notes}
    if not repo.is_dir():
        reasons.append(_reason("repo_missing", str(repo)))
        return _emit(_envelope(True, "not_ready", "preflight cannot run: repo missing",
                               {"ready": False, **facts},
                               next_actions=["pass the delivery worktree's canonical path"]))

    try:
        facts["head"] = _head_sha(repo)
    except Blocked as blocked:
        reasons.append(_reason(blocked.code, blocked.detail))
    try:
        git_dir = _resolve_git_path(repo, _git(
            repo, ["rev-parse", "--git-dir"], "git_dir_unreadable").strip())
        common_dir = _resolve_git_path(repo, _git(
            repo, ["rev-parse", "--git-common-dir"], "git_common_dir_unreadable").strip())
        if git_dir.resolve() == common_dir.resolve():
            reasons.append(_reason(
                "primary_checkout_selected",
                "modification work belongs in a linked worktree, not the primary checkout"))
    except Blocked as blocked:
        reasons.append(_reason(blocked.code, blocked.detail))
    try:
        abbrev = _git(repo, ["rev-parse", "--abbrev-ref", "HEAD"],
                      "head_unreadable").strip()
        if abbrev == "HEAD":
            facts["detached"] = True
            notes.append(_reason("detached_head", facts["head"]))
        else:
            facts["detached"] = False
            facts["branch"] = abbrev
    except Blocked as blocked:
        reasons.append(_reason(blocked.code, blocked.detail))
    try:
        clean, dirty = _porcelain_dirty(repo, "worktree_status_unreadable")
        facts["worktree"]["clean"] = clean
        facts["worktree"]["dirty"] = dirty[:50]
        facts["worktree"]["dirty_count"] = len(dirty)
        if not clean:
            reasons.append(_reason("worktree_dirty",
                                   {"files": dirty[:50], "count": len(dirty)}))
    except Blocked as blocked:
        reasons.append(_reason(blocked.code, blocked.detail))
    try:
        primary = _primary_checkout(repo)
        primary_clean, primary_dirty = _porcelain_dirty(
            primary, "primary_status_unreadable")
        facts["primary"] = {"path": str(primary), "clean": primary_clean,
                            "dirty_count": len(primary_dirty)}
        if not primary_clean:
            reasons.append(_reason(
                "primary_checkout_dirty",
                {"path": str(primary), "count": len(primary_dirty)}))
    except Blocked as blocked:
        reasons.append(_reason(blocked.code, blocked.detail))
    if args.worktree is not None:
        recorded = Path(args.worktree.split("::", 1)[1])
        try:
            same = recorded.resolve() == repo.resolve()
        except OSError:
            same = False
        if not same:
            reasons.append(_reason(
                "worktree_repo_mismatch",
                {"worktree": args.worktree, "repo": str(repo)}))

    if args.base is not None:
        base = {"ref": args.base}
        try:
            completed = subprocess.run(
                ["git", "-C", str(repo), "rev-parse", "--verify", "--quiet",
                 f"{args.base}^{{commit}}"],
                capture_output=True, text=True, timeout=30)
        except (OSError, subprocess.SubprocessError) as error:
            reasons.append(_reason("base_unreadable", str(error)))
            completed = None
        if completed is None:
            pass
        elif completed.returncode != 0 or not completed.stdout.strip():
            reasons.append(_reason("base_unresolved", args.base))
        else:
            base["sha"] = completed.stdout.strip()
            try:
                counts = _git(repo, ["rev-list", "--left-right", "--count",
                                     f"{args.base}...HEAD"],
                              "base_unreadable").split()
                behind, ahead = int(counts[0]), int(counts[1])
            except (Blocked, ValueError, IndexError) as error:
                reasons.append(_reason(
                    "base_unreadable",
                    getattr(error, "detail", None) or str(error)))
            else:
                base.update({"behind": behind, "ahead": ahead})
                if behind:
                    notes.append(_reason("behind_base",
                                         {"base": args.base, "behind": behind}))
        facts["base"] = base

    if args.remote is not None:
        remote = {"name": args.remote}
        pattern = (f"refs/heads/{facts['branch']}" if facts["branch"]
                   else "HEAD")
        try:
            completed = subprocess.run(
                ["git", "-C", str(repo), "ls-remote", args.remote, pattern],
                capture_output=True, text=True, timeout=30)
        except (OSError, subprocess.SubprocessError) as error:
            reasons.append(_reason("remote_unreachable",
                                   {"remote": args.remote, "detail": str(error)}))
        else:
            if completed.returncode != 0:
                reasons.append(_reason(
                    "remote_unreachable",
                    {"remote": args.remote,
                     "detail": completed.stderr.strip() or "ls-remote failed"}))
            else:
                matched = [line.split()[0] for line in completed.stdout.splitlines()
                           if line.strip()]
                remote["ref"] = pattern
                remote["reachable"] = True
                remote["matched"] = bool(matched)
                remote["sha"] = matched[0] if matched else None
                if not matched:
                    reasons.append(_reason(
                        "remote_ref_missing",
                        {"remote": args.remote, "ref": pattern}))
        facts["remote"] = remote

    ready = not reasons
    return _emit(_envelope(
        True, "ready" if ready else "not_ready",
        (f"preflight ready for {str(repo)} at "
         f"{(facts['head'] or '?')[:12]}" if ready else
         f"preflight found {len(reasons)} blocker(s) for {repo}"),
        {"ready": ready, **facts},
        next_actions=([] if ready else
                      ["resolve every data.reasons entry before integrating",
                       "primary_checkout_dirty / worktree_dirty name the checkout and count"])))


def _terminal_summary(payload):
    """`(total_count, truncated, listed)` from `orca terminal list --json` output.

    Accepts the CLI envelope (`{ok, result: {terminals, totalCount, truncated}}`)
    or the bare result object; anything else is `terminals_invalid`, an `ok: false`
    envelope is `terminals_unavailable`.
    """
    if not isinstance(payload, dict):
        _blocked("terminals_invalid", "output is not a JSON object")
    if payload.get("ok") is False:
        error = payload.get("error")
        detail = error.get("code") if isinstance(error, dict) else error
        _blocked("terminals_unavailable", detail or "orca reported ok=false")
    result = payload.get("result")
    if not isinstance(result, dict):
        result = payload
    total = result.get("totalCount")
    if not isinstance(total, int) or isinstance(total, bool):
        _blocked("terminals_invalid", "totalCount missing or not an integer")
    terminals = result.get("terminals")
    return {"total_count": total,
            "truncated": result.get("truncated") is True,
            "listed": len(terminals) if isinstance(terminals, list) else None}


def _terminal_inventory(args):
    """The sessions fact for `receipt`: a saved `--json` file or a live `orca` call."""
    if args.terminals_json is not None and args.orca is not None:
        raise ValueError("terminal_input_conflict")
    if args.terminals_json is not None:
        target = Path(args.terminals_json)
        try:
            payload = json.loads(target.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as error:
            _blocked("terminals_invalid", f"{target}: {error}")
        summary = _terminal_summary(payload)
        summary["source"] = "file"
        return summary
    if args.orca is not None:
        if args.terminal_worktree is None:
            raise ValueError("terminal_worktree_required")
        try:
            completed = subprocess.run(
                [args.orca, "terminal", "list", "--worktree",
                 args.terminal_worktree, "--json"],
                capture_output=True, text=True, timeout=30)
        except (OSError, subprocess.SubprocessError) as error:
            _blocked("terminals_unavailable", str(error))
        if completed.returncode != 0:
            _blocked("terminals_unavailable",
                     completed.stderr.strip() or "orca terminal list failed")
        try:
            payload = json.loads(completed.stdout)
        except json.JSONDecodeError as error:
            _blocked("terminals_invalid", str(error))
        summary = _terminal_summary(payload)
        summary["source"] = "orca"
        summary["worktree"] = args.terminal_worktree
        return summary
    if args.terminal_worktree is not None:
        raise ValueError("terminal_worktree_requires_orca")
    return None


def receipt(args):
    """The read-only closeout verification worktree-delivery §5 used to assemble.

    One judgement, three facts: the archive-root lookup state, a full revalidation
    of every registered archive (manifest digest, sealed file digests, record
    schemas, in-archive log paths), and — when terminal input is supplied — the
    `totalCount` proof that no session survived. `verified` is true only when
    `reasons` is empty; retained sessions are a declared value
    (`--retain-sessions "<why>"`), never a silent pass.
    """
    root = delivery_archive.root_directory(args.root)
    lookup_args = {"issue": args.issue, "worktree": args.worktree,
                   "trial": args.trial}
    lookup_args = {key: value for key, value in lookup_args.items()
                   if value is not None}
    if not lookup_args:
        raise ValueError("archive_lookup_key_required")
    if args.head is not None and not (
            len(args.head) == HEAD_SHA_LENGTH
            and all(c in "0123456789abcdef" for c in args.head)):
        raise ValueError("head_sha_invalid")

    reasons = []
    sessions = None
    try:
        sessions = _terminal_inventory(args)
    except Blocked as blocked:
        reasons.append(_reason(blocked.code, blocked.detail))
    if args.retain_sessions is not None:
        reason = args.retain_sessions
        if (not isinstance(reason, str) or not reason.strip()
                or len(reason) > 200 or re.search(r"[()\n]", reason)):
            raise ValueError("retain_sessions_reason_invalid")
        if args.terminals_json is None and args.orca is None:
            raise ValueError("retain_sessions_requires_terminal_input")

    found = delivery_archive.lookup(str(root), **lookup_args)
    state = found["state"]
    archive = {"state": state, "lookup_ok": found["ok"],
               "tail_incomplete": found["tail_incomplete"]}
    if found["tail_incomplete"]:
        reasons.append(_reason("archive_index_tail_incomplete"))
    if state == delivery_archive.UNKNOWN:
        reasons.append(_reason("archive_unknown",
                               "no archive or `none` declaration exists for this key"))
    elif state == delivery_archive.UNVERIFIED:
        reasons.append(_reason("archive_unverified",
                               found["unverified"] or found["archived"]))
    elif state == delivery_archive.ARCHIVED:
        entries = []
        all_intact = True
        head_bound = False
        for entry in found["archived"]:
            intact, passed_heads = _archived_entry_intact(entry)
            row = {"name": entry["name"], "path": entry["path"],
                   "intact": intact}
            if args.head is not None:
                row["verified_for_head"] = args.head in passed_heads
                head_bound = head_bound or row["verified_for_head"]
            entries.append(row)
            all_intact = all_intact and intact
        archive["entries"] = entries
        if not all_intact:
            reasons.append(_reason("archive_corrupt",
                                   [row["name"] for row in entries
                                    if not row["intact"]]))
        if args.head is not None and all_intact and not head_bound:
            reasons.append(_reason("archive_head_unverified",
                                   {"head": args.head}))
    elif state == delivery_archive.NONE:
        archive["none"] = found["none"]

    if sessions is not None:
        sessions["clear"] = sessions["total_count"] == 0
        if args.retain_sessions is not None:
            sessions["retained"] = args.retain_sessions
        elif not sessions["clear"]:
            reasons.append(_reason(
                "sessions_remaining",
                {"total_count": sessions["total_count"],
                 "truncated": sessions["truncated"]}))

    verified = not reasons
    data = {"verified": verified, "reasons": reasons, "archive": archive}
    if sessions is not None:
        data["sessions"] = sessions
    return _emit(_envelope(
        True, "verified" if verified else "unverified",
        (f"delivery receipt verified: archive {state}"
         + (f", {sessions['total_count']} session(s)"
            if sessions is not None else "") if verified else
         f"delivery receipt failed: {len(reasons)} reason(s)"),
        data,
        next_actions=([] if verified else
                      ["read data.archive.state and data.reasons before reporting delivery",
                       "sessions_remaining is resolved by release or --retain-sessions \"<why>\""])))


class _Parser(argparse.ArgumentParser):
    """Usage errors keep the fixed envelope on stderr instead of argparse's text."""

    def error(self, message):
        detail = {"code": "usage_error", "detail": message}
        _emit(_envelope(False, "error", f"usage_error: {message}", errors=[detail]),
              stream=sys.stderr)
        raise SystemExit(2)


def build_parser():
    parser = _Parser(
        description="Record a delivery verification, archive its evidence, prove the "
                    "read-back; read-only preflight and receipt judgements.")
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

    pre = sub.add_parser(
        "preflight",
        help="read-only: delivery pre-checks (worktree identity, cleanliness, "
             "primary-checkout boundary, base/remote) as one JSON verdict")
    pre.add_argument("--json", action="store_true",
                     help="accepted for contract symmetry; output is always the fixed JSON envelope")
    pre.add_argument("--repo", required=True, help="delivery worktree path")
    pre.add_argument("--worktree", help="optional <repoId>::<path> selector to cross-check")
    pre.add_argument("--base", help="expected integration base ref; must resolve locally")
    pre.add_argument("--remote", help="remote name; probes `git ls-remote` reachability")
    pre.set_defaults(func=preflight)

    rcp = sub.add_parser(
        "receipt",
        help="read-only: archive lookup + revalidation and terminal totalCount "
             "as one delivery receipt")
    rcp.add_argument("--json", action="store_true",
                     help="accepted for contract symmetry; output is always the fixed JSON envelope")
    rcp.add_argument("--root", required=True, help="archive root (deployment input)")
    rcp.add_argument("--issue", type=int, help="archive lookup by issue number")
    rcp.add_argument("--worktree", help="archive lookup by <repoId>::<path> selector")
    rcp.add_argument("--trial", help="archive lookup by trial id")
    rcp.add_argument("--head", help="optional 40-hex HEAD an archived record must verify")
    rcp.add_argument("--terminals-json",
                     help="saved `orca terminal list --json` output to verify totalCount")
    rcp.add_argument("--orca", help="orca CLI path; runs `terminal list --json` itself")
    rcp.add_argument("--terminal-worktree",
                     help="<repoId>::<path> selector for --orca terminal list")
    rcp.add_argument("--retain-sessions",
                     help="declare retained sessions with a reason, e.g. the delivery "
                          "terminal kept by `terminal close --all --exclude-self` "
                          "(requires terminal input)")
    rcp.set_defaults(func=receipt)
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
