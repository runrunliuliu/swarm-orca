"""Post-hoc offline replay of frozen `main` SHAs against an external hidden eval.

Why this exists (peer-long-horizon README §6.1 rule 4): a long-horizon Peer Swarm
run must not be instrumented while it is live. The integrator already records every
accepted merge as a `merge_ok` line in `integrator.jsonl` carrying
`(observedAt, newMainSha, cumulativeUsageSnapshot)`; after the Run ends this tool
replays that journal — `git archive` each frozen SHA into a temporary directory,
run the out-of-tree `hidden_eval` harness there under `peer_swarm.runner`'s
sanitized subprocess, and emit the time/pass-rate and token/pass-rate ladders.

Evidence discipline:

* the report (`replay-report.json`), one `evals/<index>.json` per evaluated point,
  and `manifest.json` (per-file SHA256) are written with per-file `fsync` and a
  read-back re-hash check (`verify_archive`); no global `sync` is ever invoked;
* `cumulativeUsageSnapshot` is preserved verbatim and normalized to
  `tokens`/`coverage` — a missing or unmeasured token count stays `null` with
  `coverage: "unknown"`, never coerced to zero;
* a point that cannot be evaluated (missing SHA, archive failure, harness error,
  timeout, unparsable harness output) is recorded with its outcome and the batch
  continues; the ladder keeps every point so a mid-run regression stays visible.

`hidden_eval` contract: a directory containing `manifest.json`:

    {"schemaVersion": 1,
     "harnessArgv": ["python3", "{hiddenEval}/run.py", "{workdir}"],
     "limits": {"cpuSeconds": 60, "memoryBytes": 536870912,
                "wallSeconds": 120, "outputBytes": 1048576},
     "threads": 4, "cpuAffinity": [0, 1]}

`{workdir}` (the extracted tree) and `{hiddenEval}` (the manifest's own
directory) are substituted per point; the harness must print one JSON object
`{"passed": int, "total": int, "score": number?}` as its entire stdout. The
harness runs with `runner.sanitize_environment`, so it cannot see `ORCA_*` /
`SWARM_*` / credential-shaped variables and `PYTHONPATH` is stripped — resolve
the target's sources via `sys.path` inside the harness, not the environment.
"""

import argparse
import hashlib
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
from pathlib import Path

from coordinator_io import now, timestamp, write_new

from peer_swarm import runner
from peer_swarm.errors import Refusal, refuse

SCHEMA_VERSION = 1
ARMS = ("A1", "A2", "B")
MANIFEST_NAME = "manifest.json"
REPORT_NAME = "replay-report.json"
EVAL_DIR = "evals"
MAX_SKIPPED_KEPT = 50
_SHA = re.compile(r"^[0-9a-fA-F]{4,64}$")
_COVERAGE = ("exact", "partial", "unknown")
_PLACEHOLDERS = ("{workdir}", "{hiddenEval}")
_LIMIT_BOUNDS = {
    "cpuSeconds": (1, 86400),
    "memoryBytes": (1 << 20, 1 << 40),
    "wallSeconds": (1, 86400),
    "outputBytes": (1024, 64 << 20),
}


def _read_json(path, *, field):
    try:
        raw = Path(path).read_bytes()
    except OSError as error:
        raise Refusal("peer_bench_replay_input_unreadable", field=field,
                      path=str(path), reason=type(error).__name__) from None
    try:
        return json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        raise Refusal("peer_bench_replay_input_invalid", field=field,
                      path=str(path), reason="not_json") from None


def _sha256_file(path):
    digestor = hashlib.sha256()
    with open(path, "rb") as stream:
        for chunk in iter(lambda: stream.read(1 << 20), b""):
            digestor.update(chunk)
    return digestor.hexdigest()


# ---------------------------------------------------------------------------
# hidden_eval manifest


def load_manifest(hidden_eval):
    """Load and validate `<hidden_eval>/manifest.json`; returns the resolved spec."""
    directory = Path(hidden_eval)
    manifest_path = directory / MANIFEST_NAME
    document = _read_json(manifest_path, field="hiddenEvalManifest")
    if not isinstance(document, dict) or document.get("schemaVersion") != SCHEMA_VERSION:
        refuse("peer_bench_replay_manifest_invalid", field="schemaVersion",
               path=str(manifest_path))
    argv = document.get("harnessArgv")
    if (not isinstance(argv, list) or not argv
            or any(not isinstance(item, str) or not item or "\x00" in item
                   for item in argv)):
        refuse("peer_bench_replay_manifest_invalid", field="harnessArgv")
    if "{workdir}" not in " ".join(argv):
        refuse("peer_bench_replay_manifest_invalid", field="harnessArgv",
               reason="missing_workdir_placeholder")
    limits = document.get("limits")
    if not isinstance(limits, dict):
        refuse("peer_bench_replay_manifest_invalid", field="limits")
    resolved_limits = {}
    for name, (low, high) in _LIMIT_BOUNDS.items():
        value = limits.get(name)
        if isinstance(value, bool) or not isinstance(value, int) or not low <= value <= high:
            refuse("peer_bench_replay_manifest_invalid", field="limits." + name,
                   value=repr(value))
        resolved_limits[name] = value
    extra_limits = sorted(set(limits) - set(_LIMIT_BOUNDS))
    if extra_limits:
        refuse("peer_bench_replay_manifest_invalid", fields=extra_limits)
    threads = document.get("threads", 4)
    if isinstance(threads, bool) or not isinstance(threads, int) or not 1 <= threads <= 64:
        refuse("peer_bench_replay_manifest_invalid", field="threads")
    affinity = document.get("cpuAffinity")
    if affinity is not None:
        if (not isinstance(affinity, list) or not affinity
                or any(isinstance(c, bool) or not isinstance(c, int) or c < 0
                       for c in affinity)):
            refuse("peer_bench_replay_manifest_invalid", field="cpuAffinity")
        affinity = sorted(set(affinity))
    return {
        "schemaVersion": SCHEMA_VERSION,
        "harnessArgv": list(argv),
        "limits": resolved_limits,
        "threads": threads,
        "cpuAffinity": affinity,
        "directory": directory.resolve(),
    }


def _substitute(argv, *, workdir, hidden_eval):
    return [item.replace("{workdir}", str(workdir)).replace("{hiddenEval}", str(hidden_eval))
            for item in argv]


# ---------------------------------------------------------------------------
# integrator.jsonl journal


def _normalize_usage(snapshot):
    """Unknown stays unknown: an absent token measurement is `null`, never `0`."""
    snapshot = snapshot if isinstance(snapshot, dict) else None
    tokens = None
    coverage = "unknown"
    if snapshot is not None:
        raw_tokens = snapshot.get("tokens")
        if isinstance(raw_tokens, int) and not isinstance(raw_tokens, bool) and raw_tokens >= 0:
            tokens = raw_tokens
        raw_coverage = snapshot.get("coverage")
        if isinstance(raw_coverage, str) and raw_coverage in _COVERAGE:
            coverage = raw_coverage
    return {"tokens": tokens, "coverage": coverage,
            "snapshot": snapshot}


def read_integrator_jsonl(path):
    """Return (merge_ok metas in journal order, skipped records with reasons)."""
    try:
        lines = Path(path).read_bytes().decode("utf-8").splitlines()
    except (OSError, UnicodeDecodeError) as error:
        raise Refusal("peer_bench_replay_input_unreadable", field="integratorJsonl",
                      path=str(path), reason=type(error).__name__) from None
    points, skipped = [], []
    for number, line in enumerate(lines, 1):
        if not line.strip():
            continue
        try:
            record = json.loads(line)
        except json.JSONDecodeError:
            skipped.append({"line": number, "reason": "not_json"})
            continue
        if not isinstance(record, dict):
            skipped.append({"line": number, "reason": "not_object"})
            continue
        kind = record.get("type", record.get("event"))
        if kind != "merge_ok":
            continue
        meta = {"line": number}
        for field in ("sourceBranch", "sourceSha", "verifyDurationMs"):
            if field in record:
                meta[field] = record[field]
        observed = record.get("observedAt")
        try:
            timestamp(str(observed))
        except (ValueError, TypeError):
            skipped.append({"line": number, "reason": "observedAt_invalid",
                            "newMainSha": record.get("newMainSha")})
            continue
        meta["observedAt"] = observed
        sha = record.get("newMainSha")
        if not isinstance(sha, str) or not _SHA.match(sha):
            skipped.append({"line": number, "reason": "newMainSha_invalid",
                            "observedAt": observed})
            continue
        meta["newMainSha"] = sha
        meta.update(_normalize_usage(record.get("cumulativeUsageSnapshot")))
        points.append(meta)
    return points, skipped


# ---------------------------------------------------------------------------
# git archive extraction (member-validated; no links, no traversal)


def _git(repo, *args):
    return subprocess.run(["git", "-C", str(repo), *args],
                          stdout=subprocess.PIPE, stderr=subprocess.PIPE)


def _extract_tar(stream, target):
    """Extract a `git archive` tar member-by-member, refusing links and traversal."""
    target = Path(target)
    with tarfile.open(fileobj=stream, mode="r:") as archive:
        for member in archive:
            if member.type in (tarfile.XHDTYPE, tarfile.XGLTYPE):
                continue  # pax per-file/global headers carry metadata, not content
            name = member.name
            parts = [part for part in name.split("/") if part not in ("", ".")]
            if (not parts or name.startswith("/") or "\\" in name
                    or any(part == ".." for part in parts)):
                refuse("peer_bench_replay_archive_unsafe", member=name)
            destination = target.joinpath(*parts)
            if member.isdir():
                destination.mkdir(parents=True, exist_ok=True)
            elif member.isfile():
                destination.parent.mkdir(parents=True, exist_ok=True)
                source = archive.extractfile(member)
                if source is None:
                    refuse("peer_bench_replay_archive_unsafe", member=name)
                with open(destination, "wb") as out:
                    shutil.copyfileobj(source, out)
                os.chmod(destination, member.mode & 0o777 or 0o644)
            else:
                # symlinks/hardlinks/devices are outside the bench contract
                refuse("peer_bench_replay_archive_unsafe", member=name,
                       kind=member.type.decode("ascii", "replace"))


def _archive_tree(repo, sha, workdir):
    result = _git(repo, "archive", "--format=tar", sha)
    if result.returncode != 0:
        detail = result.stderr.decode("utf-8", "replace").strip()[-400:]
        return "archive_failed", detail
    Path(workdir).mkdir(parents=True, exist_ok=True)
    try:
        _extract_tar(io.BytesIO(result.stdout), workdir)
    except tarfile.TarError as error:
        return "archive_failed", "tar: " + str(error)
    except Refusal as refusal:
        return "archive_failed", refusal.code + ":" + repr(refusal.details)
    return None, None


# ---------------------------------------------------------------------------
# harness output -> pass/total


def _parse_harness_output(output):
    try:
        document = json.loads(output)
    except (json.JSONDecodeError, UnicodeDecodeError):
        return None
    if not isinstance(document, dict):
        return None
    passed, total = document.get("passed"), document.get("total")
    if (isinstance(passed, bool) or isinstance(total, bool)
            or not isinstance(passed, int) or not isinstance(total, int)
            or total <= 0 or passed < 0 or passed > total):
        return None
    result = {"passed": passed, "total": total,
              "passRate": round(passed / total, 6)}
    score = runner.finite_score(document.get("score"))
    if score is not None:
        result["score"] = score
    return result


# ---------------------------------------------------------------------------
# evidence writing + read-back verification


def _iter_files(root):
    root = Path(root)
    for path in sorted(root.rglob("*")):
        if path.is_file() and not path.is_symlink():
            yield path


def write_manifest(out_dir):
    """Write `manifest.json`: per-file SHA256 over everything else in `out_dir`."""
    out_dir = Path(out_dir)
    entries = []
    for path in _iter_files(out_dir):
        if path.name == MANIFEST_NAME:
            continue
        entries.append({"path": path.relative_to(out_dir).as_posix(),
                        "sha256": _sha256_file(path), "bytes": path.stat().st_size})
    manifest = {"schemaVersion": SCHEMA_VERSION, "kind": "peer-bench-replay-evidence",
                "files": entries}
    write_new(out_dir / MANIFEST_NAME, manifest)
    return manifest


def verify_archive(out_dir):
    """Read back every manifest entry and re-hash; no writes, no global sync."""
    out_dir = Path(out_dir)
    manifest = _read_json(out_dir / MANIFEST_NAME, field="manifest")
    files = manifest.get("files") if isinstance(manifest, dict) else None
    if not isinstance(files, list):
        raise Refusal("peer_bench_replay_manifest_invalid", field="files")
    checked, mismatches, missing = 0, [], []
    listed = set()
    for entry in files:
        if not isinstance(entry, dict):
            mismatches.append({"path": None, "reason": "entry_not_object"})
            continue
        rel = entry.get("path")
        listed.add(rel)
        target = (out_dir / str(rel)).resolve()
        if out_dir.resolve() not in target.parents:
            mismatches.append({"path": rel, "reason": "path_escapes_root"})
            continue
        if not target.is_file():
            missing.append(rel)
            continue
        actual = _sha256_file(target)
        checked += 1
        if actual != entry.get("sha256"):
            mismatches.append({"path": rel, "expected": entry.get("sha256"),
                               "actual": actual})
    unlisted = sorted(p.relative_to(out_dir).as_posix() for p in _iter_files(out_dir)
                      if p.relative_to(out_dir).as_posix() != MANIFEST_NAME
                      and p.relative_to(out_dir).as_posix() not in listed)
    return {"ok": not mismatches and not missing and not unlisted,
            "checked": checked, "missing": missing,
            "mismatches": mismatches, "unlisted": unlisted}


# ---------------------------------------------------------------------------
# the replay itself


_OUTCOME_FIELDS = ("outcome", "error", "wallSeconds", "exitCode", "passed",
                   "total", "passRate", "score")


def _point_base(index, meta):
    point = {"index": index, "observedAt": meta["observedAt"],
             "newMainSha": meta["newMainSha"],
             "tokens": meta["tokens"], "coverage": meta["coverage"]}
    for field in ("sourceBranch", "sourceSha", "verifyDurationMs"):
        if field in meta:
            point[field] = meta[field]
    if meta.get("snapshot") is not None:
        point["usageSnapshot"] = meta["snapshot"]
    if meta.get("baseline"):
        point["baseline"] = True
    return point


def _evaluate_point(index, meta, *, repo, manifest, sandbox):
    """Evaluate one frozen SHA; returns (base, outcome_fields, eval_document)."""
    workdir = sandbox / "trees" / f"{index:04d}"
    point = _point_base(index, meta)
    eval_doc = {"schemaVersion": SCHEMA_VERSION, "index": index,
                "newMainSha": meta["newMainSha"], "observedAt": meta["observedAt"]}
    failure, detail = _archive_tree(repo, meta["newMainSha"], workdir)
    if failure is not None:
        outcome = {"outcome": failure, "error": detail, "passRate": None,
                   "passed": None, "total": None}
        point.update(outcome)
        eval_doc.update({"outcome": failure, "error": detail})
        return point, outcome, eval_doc

    argv = _substitute(manifest["harnessArgv"], workdir=workdir,
                       hidden_eval=manifest["directory"])
    env = runner.sanitize_environment(
        os.environ, home=sandbox / "home", temp=sandbox / "tmp",
        threads=manifest["threads"])
    (sandbox / "home").mkdir(parents=True, exist_ok=True)
    (sandbox / "tmp").mkdir(parents=True, exist_ok=True)
    process = runner.run(argv, cwd=workdir, env=env,
                         limits=manifest["limits"],
                         affinity=manifest["cpuAffinity"])
    eval_doc["process"] = process
    if process["timedOut"]:
        outcome = "timeout"
    elif process["exitCode"] != 0:
        outcome = "harness_error"
    else:
        outcome = "ok"
    result = _parse_harness_output(process["output"]) if outcome == "ok" else None
    if outcome == "ok" and result is None:
        outcome = "output_invalid"
    fields = {"outcome": outcome, "wallSeconds": process["wallSeconds"],
              "exitCode": process["exitCode"],
              "passed": result["passed"] if result else None,
              "total": result["total"] if result else None,
              "passRate": result["passRate"] if result else None}
    if result and "score" in result:
        fields["score"] = result["score"]
    point.update(fields)
    eval_doc.update({"outcome": outcome, "result": result})
    return point, fields, eval_doc


def replay(*, repo, integrator_jsonl, hidden_eval, arm, plan, out_dir,
           baseline_sha=None, baseline_observed_at=None, keep_workdirs=False):
    """Run the offline replay; returns the report document. Raises Refusal.

    `integrator_jsonl` may be None only when `baseline_sha` supplies the single
    frozen point (the single-generation baseline mode).
    """
    if arm not in ARMS:
        refuse("peer_bench_replay_arm_invalid", arm=arm, supported=list(ARMS))
    if integrator_jsonl is None and baseline_sha is None:
        refuse("peer_bench_replay_empty", reason="no_journal_or_baseline")
    repo = Path(repo)
    probe = _git(repo, "rev-parse", "--git-dir")
    if probe.returncode != 0:
        refuse("peer_bench_replay_repo_invalid", repo=str(repo),
               detail=probe.stderr.decode("utf-8", "replace").strip()[-200:])
    manifest = load_manifest(hidden_eval)
    try:
        plan_sha = _sha256_file(plan)
    except OSError as error:
        raise Refusal("peer_bench_replay_input_unreadable", field="plan",
                      path=str(plan), reason=type(error).__name__) from None
    if integrator_jsonl is None:
        metas, skipped = [], []
    else:
        metas, skipped = read_integrator_jsonl(integrator_jsonl)
    generated = now()
    if baseline_sha is not None:
        if not isinstance(baseline_sha, str) or not _SHA.match(baseline_sha):
            refuse("peer_bench_replay_baseline_invalid", sha=repr(baseline_sha))
        metas.insert(0, {"observedAt": baseline_observed_at or generated,
                         "newMainSha": baseline_sha, "baseline": True,
                         **_normalize_usage(None)})
    if not metas:
        refuse("peer_bench_replay_empty", reason="no_merge_ok_points")

    out_dir = Path(out_dir)
    if out_dir.exists():
        refuse("peer_bench_replay_output_exists", out=out_dir)
    (out_dir / EVAL_DIR).mkdir(parents=True)
    sandbox = Path(tempfile.mkdtemp(prefix="peer-bench-replay-"))
    points, cache = [], {}
    try:
        for index, meta in enumerate(metas):
            sha = meta["newMainSha"]
            if sha in cache:
                cached_fields, cached_doc = cache[sha]
                point = _point_base(index, meta)
                point.update({k: cached_fields[k] for k in _OUTCOME_FIELDS
                              if k in cached_fields})
                point["cached"] = True
                eval_doc = dict(cached_doc, index=index, cached=True,
                                observedAt=meta["observedAt"])
            else:
                point, fields, eval_doc = _evaluate_point(
                    index, meta, repo=repo, manifest=manifest, sandbox=sandbox)
                cache[sha] = (fields, eval_doc)
            points.append(point)
            write_new(out_dir / EVAL_DIR / f"{index:04d}.json", eval_doc)
    finally:
        if not keep_workdirs:
            shutil.rmtree(sandbox, ignore_errors=True)
        else:
            print(f"workdirs kept: {sandbox}", file=sys.stderr)

    outcome_counts = {}
    for point in points:
        outcome_counts[point["outcome"]] = outcome_counts.get(point["outcome"], 0) + 1
    last_rate = next((p["passRate"] for p in reversed(points)
                      if p.get("passRate") is not None), None)
    report = {
        "schemaVersion": SCHEMA_VERSION,
        "kind": "peer-bench-replay",
        "arm": arm,
        "planSha256": plan_sha,
        "repo": str(repo),
        "hiddenEval": str(manifest["directory"]),
        "baselineSha": baseline_sha,
        "integratorJsonl": str(integrator_jsonl) if integrator_jsonl else None,
        "generatedAt": generated,
        "orderedBy": "journal",
        "points": points,
        "summary": {
            "points": len(points),
            "mergeOk": len(metas) - (1 if baseline_sha else 0),
            "skipped": len(skipped),
            "outcomes": outcome_counts,
            "finalPassRate": last_rate,
        },
        "skipped": skipped[:MAX_SKIPPED_KEPT],
        "skippedTruncated": max(0, len(skipped) - MAX_SKIPPED_KEPT),
    }
    write_new(out_dir / REPORT_NAME, report)
    write_manifest(out_dir)
    return report


# ---------------------------------------------------------------------------
# CLI


_RUN_REQUIRED = ("repo", "hidden_eval", "arm", "plan", "out")


def _parser():
    parser = argparse.ArgumentParser(prog="peer_bench.replay", description=__doc__)
    parser.add_argument("--repo", help="bench git repo (bare or normal)")
    parser.add_argument("--integrator-jsonl",
                        help="integrator.jsonl journal; optional with --baseline-sha")
    parser.add_argument("--hidden-eval", help="external hidden_eval directory")
    parser.add_argument("--arm", choices=ARMS)
    parser.add_argument("--plan", help="frozen plan file; its SHA256 is recorded")
    parser.add_argument("--out", help="fresh evidence directory (must not exist)")
    parser.add_argument("--baseline-sha", default=None,
                        help="also replay one frozen single-generation baseline SHA first")
    parser.add_argument("--baseline-observed-at", default=None)
    parser.add_argument("--keep-workdirs", action="store_true")
    parser.add_argument("--verify", metavar="DIR",
                        help="read-back SHA256 check of an existing evidence directory")
    return parser


def main(argv=None):
    args = _parser().parse_args(argv)
    try:
        if args.verify:
            result = verify_archive(args.verify)
            print(json.dumps(result, sort_keys=True))
            return 0 if result["ok"] else 1
        missing = [name for name in _RUN_REQUIRED if getattr(args, name) is None]
        if missing:
            raise Refusal("peer_bench_replay_usage", missing=missing)
        report = replay(repo=args.repo, integrator_jsonl=args.integrator_jsonl,
                        hidden_eval=args.hidden_eval, arm=args.arm,
                        plan=args.plan, out_dir=args.out,
                        baseline_sha=args.baseline_sha,
                        baseline_observed_at=args.baseline_observed_at,
                        keep_workdirs=args.keep_workdirs)
        print(json.dumps({"ok": True, "report": str(Path(args.out) / REPORT_NAME),
                          "points": report["summary"]["points"],
                          "finalPassRate": report["summary"]["finalPassRate"]},
                         sort_keys=True))
        return 0
    except Refusal as refusal:
        print(json.dumps(refusal.as_dict(), sort_keys=True))
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
