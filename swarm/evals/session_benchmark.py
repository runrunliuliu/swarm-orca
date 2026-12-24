#!/usr/bin/env python3
"""Session-log normalization and A/B benchmark comparison for the M0 ruler.

Pure standard library (Python 3.10+), repository-agnostic: every input —
question bank, repo dir, session logs, ``--record`` products, ``--results``
files — arrives through explicit arguments. Nothing here hard-codes a
``swarm-orca`` path or a question id, so any checkout can reuse the same
normalization and comparison engine with its own bank.

Two jobs:

1. ``normalize`` — turn a standardized session/tool-call log into the run
   shape ``score_counterfactual.py --results`` consumes. Accepted log forms:
   JSONL (one record per line) or a JSON document holding ``records`` /
   ``runs``-style lists. Record contract::

       {"type": "tool_call", "tool": "Bash", "input": {"command": "rg ..."}}
       {"type": "tool_call", "tool": "Read", "input": {"file_path": "...",
                                                        "offset": 10, "limit": 40}}
       {"type": "turn"}
       {"type": "meta", "run_id": "...", "model": "...", "effort": "...",
        "answers": {"Q-...": "..."}, "started_at": ..., "finished_at": ...}

   Bare objects carrying tool-call keys (``tool``/``name``/``command``/
   ``input``/``arguments``/``args``/``path``/``file_path``) and no ``type``
   are treated as tool calls. ``ts``/``timestamp`` on any record feeds the
   wall-clock span when ``started_at``/``finished_at`` are absent. Anything
   unrecognized is skipped and counted, never guessed.

2. ``compare`` — grade two arms (``--baseline`` / ``--treatment``, each a
   repeatable ``[kind:]path`` where kind is ``results``, ``record`` or
   ``log``; auto-detected when omitted) and emit a deterministic A/B table:
   pass rate, ``fatal_count``, ``search_costs`` p50/mean, ``read`` and
   ``duplicate_read`` counts, turn count and wall-clock duration.

Fail-closed rule: a metric whose inputs are absent is ``null`` (reported as
``unknown``), never 0. A run without a ``tool_calls`` field has unknown
search/read costs; a group with no graded cells or no runs is flagged
``insufficient_evidence``; drifted questions stay ``drifted`` and are flagged
``question_drifted`` — they are never folded into pass or fail.
"""

from __future__ import annotations

import argparse
import json
import statistics
import sys
from datetime import datetime, timezone
from pathlib import Path

if __package__ in (None, ""):
    # Support the documented direct invocation (`python3 -B
    # swarm/evals/session_benchmark.py ...` from the repo root, or
    # `evals/session_benchmark.py` from swarm/) without PYTHONPATH.
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from evals import score_counterfactual as scorer

SCHEMA_VERSION = 1
DEFAULT_QUESTIONS = scorer.DEFAULT_QUESTIONS

TOOL_CALL_TYPES = {"tool_call", "tool", "toolcall"}
TURN_TYPES = {"turn"}
META_TYPE = "meta"
RECORDS_KEYS = ("records", "events", "entries")
RUNS_KEYS = ("runs", "sessions", "trials")

READ_TOOL_NAMES = {"read", "read_file", "view"}
# Run fields consulted for wall-clock duration, in priority order.
WALL_FIELDS = ("wall_seconds", "wall_time_s", "duration_s", "elapsed_s")
# Run fields consulted for turn count (mirrors score_counterfactual plus log-derived).
TURN_FIELDS = ("turns", "num_turns", "turn_count")
TIMESTAMP_FIELDS = ("ts", "timestamp", "time", "at")
START_FIELDS = ("started_at", "start", "started")
END_FIELDS = ("finished_at", "ended_at", "end", "finished")
META_FIELDS = ("run_id", "model", "effort", "answers", "target_repo_sha",
               "dirty", "turns", "num_turns", "turn_count", "tool_calls",
               "toolCalls") + WALL_FIELDS + START_FIELDS + END_FIELDS

# Fixed metric order keeps the comparison table deterministic.
DELTA_METRICS = (
    "pass_rate", "fatal_count",
    "search_cost.p50", "search_cost.mean",
    "reads_total", "duplicate_reads_total",
    "turns_mean", "wall_seconds_mean",
)


def _parse_timestamp(value):
    """Epoch seconds (s or ms) or ISO-8601 -> epoch seconds; None when unknown."""
    if value is None:
        return None
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        number = float(value)
        if number > 1e12:  # epoch milliseconds
            number /= 1000.0
        if number <= 0:
            return None
        return number
    if isinstance(value, str):
        text = value.strip()
        if not text:
            return None
        try:
            return float(text)
        except ValueError:
            pass
        try:
            return datetime.fromisoformat(
                text.replace("Z", "+00:00")).timestamp()
        except ValueError:
            return None
    return None


def _epoch_seconds(meta, start_fields, end_fields):
    for key in start_fields:
        value = _parse_timestamp(meta.get(key))
        if value is not None:
            start = value
            break
    else:
        start = None
    for key in end_fields:
        value = _parse_timestamp(meta.get(key))
        if value is not None:
            end = value
            break
    else:
        end = None
    return start, end


def _is_tool_record(record):
    if not isinstance(record, dict):
        return False
    kind = str(record.get("type") or "").lower()
    if kind in TOOL_CALL_TYPES:
        return True
    if kind:
        return False
    return any(key in record for key in
               ("tool", "name", "command", "cmd", "input", "arguments",
                "args", "path", "file_path", "file"))


def _is_turn_record(record):
    if not isinstance(record, dict):
        return False
    kind = str(record.get("type") or "").lower()
    return kind in TURN_TYPES or (
        not kind and str(record.get("role") or "").lower() == "assistant"
        and "content" in record)


def _timestamp_of(record):
    for key in TIMESTAMP_FIELDS:
        value = _parse_timestamp(record.get(key))
        if value is not None:
            return value
    return None


def iter_log_records(path):
    """Yield record dicts from a JSONL or JSON session log; raises on unreadable."""
    path = Path(path)
    text = path.read_text(encoding="utf-8")
    stripped = text.lstrip()
    if stripped.startswith("[") or stripped.startswith("{"):
        try:
            data = json.loads(text)
        except ValueError:
            data = None
        if data is not None:
            if isinstance(data, list):
                for item in data:
                    if isinstance(item, dict):
                        yield item
                return
            if isinstance(data, dict):
                for key in RECORDS_KEYS + RUNS_KEYS:
                    inner = data.get(key)
                    if isinstance(inner, list):
                        meta = {k: v for k, v in data.items() if k != key}
                        yield {"type": "meta", **meta}
                        for item in inner:
                            if isinstance(item, dict):
                                yield item
                        return
                yield data
                return
    for lineno, line in enumerate(text.splitlines(), 1):
        line = line.strip()
        if not line:
            continue
        try:
            record = json.loads(line)
        except ValueError:
            raise ValueError(f"{path}:{lineno}: not a JSON record")
        if isinstance(record, dict):
            yield record


def normalize_records(records, meta=None):
    """Fold raw session records into one ``--results``-shaped run dict.

    Fields that cannot be derived stay absent (unknown), never zero-filled.
    """
    run = {"run_id": "session"}
    if isinstance(meta, dict):
        for key, value in meta.items():
            if key in META_FIELDS or key == "answers":
                run[key] = value
    tool_calls = []
    saw_tool_record = False
    turns = 0
    saw_turn_marker = False
    stamps = []
    skipped = 0
    for record in records:
        kind = str(record.get("type") or "").lower()
        stamp = _timestamp_of(record)
        if stamp is not None:
            stamps.append(stamp)
        if kind == META_TYPE:
            for key, value in record.items():
                if key == "type":
                    continue
                if key in META_FIELDS or key == "answers":
                    if key == "answers" and isinstance(value, dict) \
                            and isinstance(run.get("answers"), dict):
                        run["answers"] = {**run["answers"], **value}
                    else:
                        run[key] = value
            continue
        if _is_tool_record(record):
            tool_calls.append(record)
            saw_tool_record = True
            continue
        if _is_turn_record(record):
            turns += 1
            saw_turn_marker = True
            continue
        skipped += 1
    if saw_tool_record and not any(
            isinstance(run.get(key), list)
            for key in ("tool_calls", "toolCalls")):
        run["tool_calls"] = tool_calls
    else:
        # No tool-call record in the log: absence of evidence is unknown, not
        # a measured zero. Only a meta record that explicitly declares a
        # tool_calls list (including []) keeps it as known coverage.
        for key in ("tool_calls", "toolCalls"):
            if key in run and not isinstance(run[key], list):
                run.pop(key)
    if "turns" not in run and "num_turns" not in run \
            and "turn_count" not in run:
        if saw_turn_marker:
            run["turns"] = turns
    wall = None
    for key in WALL_FIELDS:
        value = run.get(key)
        if isinstance(value, (int, float)) and not isinstance(value, bool) \
                and value > 0:
            wall = float(value)
            break
    if wall is None:
        start, end = _epoch_seconds(run, START_FIELDS, END_FIELDS)
        if start is None and stamps:
            start = min(stamps)
        if end is None and stamps:
            end = max(stamps)
        if start is not None and end is not None and end >= start:
            wall = end - start
    if wall is not None:
        run["wall_seconds"] = wall
    run["_skipped_records"] = skipped
    return run


def normalize_session(path):
    """One session log file -> one ``--results``-shaped run dict."""
    path = Path(path)
    run = normalize_records(iter_log_records(path),
                            meta={"run_id": path.stem})
    run["run_id"] = run.get("run_id") or path.stem
    return run


RESULTS_KEYS = ("answers", "results", "tool_calls", "toolCalls", "runs")


def _is_session_document(data):
    """A JSON doc shaped like a session export, not a results/record file."""
    if isinstance(data, list):
        return bool(data) and all(isinstance(item, dict) for item in data) \
            and any(_is_tool_record(item) or _is_turn_record(item)
                    or str(item.get("type") or "").lower() == META_TYPE
                    for item in data)
    if not isinstance(data, dict):
        return False
    if any(isinstance(data.get(key), list) for key in RECORDS_KEYS):
        return True
    if "type" in data:
        return True
    if any(key in data for key in RESULTS_KEYS):
        return False
    return _is_tool_record(data) or _is_turn_record(data)


def _looks_like_record(data):
    return isinstance(data, dict) and isinstance(data.get("runs"), list) \
        and data.get("record_version") is not None \
        and any(isinstance(r, dict) and "results" in r
                for r in data["runs"])


def _load_results_runs(path):
    data = json.loads(Path(path).read_text(encoding="utf-8"))
    if isinstance(data, dict) and isinstance(data.get("runs"), list):
        entries = data["runs"]
    elif isinstance(data, dict):
        entries = [data]
    elif isinstance(data, list):
        entries = data
    else:
        raise ValueError(f"{path}: expected a run object, a list, or "
                         "{'runs': [...]}")
    return [entry for entry in entries if isinstance(entry, dict)]


def _resolve_record_results(record_path):
    """Expand a ``--record`` product into the run dicts its pointers name.

    A record emits one pointer per run, all pointing at the results file the
    run came from, so each pointer resolves to exactly one run: matched by
    ``run_id`` when given, otherwise to the next unconsumed run in file
    order. A pointer with no matching run is an explicit error, never a
    silent duplication of the whole file.
    """
    record_path = Path(record_path)
    data = json.loads(record_path.read_text(encoding="utf-8"))
    if not _looks_like_record(data):
        raise ValueError(f"{record_path}: not a metrics-record product")
    base = record_path.parent
    grouped = {}
    order = []
    for entry in data["runs"]:
        target = Path(entry["results"])
        if not target.is_absolute():
            target = base / target
        key = str(target)
        if key not in grouped:
            grouped[key] = {"loaded": _load_results_runs(target),
                            "used": set(), "entries": []}
            order.append(key)
        grouped[key]["entries"].append(entry)
    runs = []
    for key in order:
        group = grouped[key]
        loaded = group["loaded"]
        for entry in group["entries"]:
            run_id = entry.get("run_id")
            match = None
            for index, candidate in enumerate(loaded):
                if index in group["used"]:
                    continue
                if run_id is None or candidate.get("run_id") == run_id:
                    match = index
                    break
            if match is None:
                raise ValueError(
                    f"{record_path}: no unclaimed run for pointer "
                    f"run_id={run_id!r} in {key}")
            group["used"].add(match)
            runs.append(loaded[match])
    return runs


def load_arm(specs):
    """Load one arm from ``[kind:]path`` specs; kind in results|record|log.

    Auto-detection order: metrics-record product -> results file -> session
    log. Session logs normalize into the same run shape, so downstream
    grading cannot tell the provenance apart.
    """
    runs = []
    for spec in specs:
        kind, sep, raw = spec.partition(":")
        if not sep or kind not in ("results", "record", "log"):
            kind, raw = "", spec
        path = Path(raw)
        if kind == "log":
            runs.append(normalize_session(path))
            continue
        if kind == "record":
            runs.extend(_resolve_record_results(path))
            continue
        if kind == "results":
            runs.extend(_load_results_runs(path))
            continue
        # Auto-detect: metrics-record/results docs first, session logs last.
        # A `.jsonl` suffix always means session log — a one-line JSONL file
        # would otherwise parse as a bare JSON object and be misread.
        data = None
        if path.suffix.lower() != ".jsonl":
            try:
                data = json.loads(path.read_text(encoding="utf-8"))
            except ValueError:
                data = None
        if data is not None:
            if _looks_like_record(data):
                runs.extend(_resolve_record_results(path))
            elif _is_session_document(data):
                if isinstance(data, dict):
                    for key in RECORDS_KEYS:
                        inner = data.get(key)
                        if isinstance(inner, list):
                            meta = {k: v for k, v in data.items() if k != key}
                            runs.append(normalize_records(inner, meta=meta))
                            break
                    else:
                        runs.append(normalize_records([data]))
                else:
                    runs.append(normalize_records(data))
            else:
                runs.extend(_load_results_runs(path))
            continue
        runs.append(normalize_session(path))
    return runs


def _is_read_call(call):
    tool = str(call.get("tool") or "").lower()
    return tool in READ_TOOL_NAMES or tool.startswith("read_")


def _read_key(call):
    path = call.get("path")
    if not path:
        return None
    text = str(path).replace("\\", "/")
    while text.startswith("./"):
        text = text[2:]
    return "path:" + text


def _run_reads(run):
    """(reads, duplicate_reads) for one run; None pair when tool_calls absent."""
    if not any(key in run for key in ("tool_calls", "toolCalls")):
        return None
    records = run.get("tool_calls", run.get("toolCalls"))
    if isinstance(records, dict):
        records = records.get("calls") or records.get("records") or []
    if not isinstance(records, (list, tuple)):
        return None
    reads = 0
    duplicates = 0
    seen = set()
    for record in records:
        call = scorer._norm_call(record)
        if call is None or not _is_read_call(call):
            continue
        reads += 1
        key = _read_key(call)
        if key is not None:
            if key in seen:
                duplicates += 1
            else:
                seen.add(key)
    return reads, duplicates


def _known_sum(values):
    known = [v for v in values if v is not None]
    return (sum(known), len(known)) if known else (None, 0)


def _mean_or_none(values):
    known = [float(v) for v in values
             if isinstance(v, (int, float)) and not isinstance(v, bool)]
    return statistics.fmean(known) if known else None


def _turn_count(run):
    for key in TURN_FIELDS:
        value = run.get(key)
        if isinstance(value, (int, float)) and not isinstance(value, bool):
            return value
    return None


def _wall_seconds(run):
    for key in WALL_FIELDS:
        value = run.get(key)
        if isinstance(value, (int, float)) and not isinstance(value, bool) \
                and value > 0:
            return float(value)
    return None


def arm_summary(runs, banks, repo_dir):
    """Grade one arm's runs and reduce them to the fixed metric set.

    Every metric that lacks inputs is None (unknown); counts of how many runs
    carried each input are kept beside the totals so a reader can see *why*
    a metric is unknown instead of guessing.
    """
    report = scorer.score_runs(banks, runs, repo_dir)
    overall = report["summary"]["overall"]

    searches, read_pairs, turns, walls = [], [], [], []
    reads_known = reads_unknown = 0
    dup_known = dup_unknown = 0
    turns_known = walls_known = 0
    for index, run in enumerate(runs):
        run_report = report["runs"][index] if index < len(report["runs"]) else {}
        searches.append((run_report.get("search_cost") or {}).get("searches"))
        pair = _run_reads(run)
        if pair is None:
            reads_unknown += 1
            dup_unknown += 1
        else:
            reads_known += 1
            read_pairs.append(pair)
            dup_known += 1
        turn = _turn_count(run)
        if turn is not None:
            turns_known += 1
        turns.append(turn)
        wall = _wall_seconds(run)
        if wall is not None:
            walls_known += 1
        walls.append(wall)

    known_searches = [v for v in searches if v is not None]
    reads_total, _ = _known_sum([p[0] for p in read_pairs])
    dup_total, _ = _known_sum([p[1] for p in read_pairs])
    summary = report["summary"]
    metrics = {
        "runs": len(runs),
        "graded_cells": overall["attempted"],
        "pass_rate": overall["pass_at_1"],
        "fatal_count": summary["fatal_count"],
        "drifted_count": summary["drifted_count"],
        "oracle_target_missing_count":
            summary["oracle_target_missing_count"],
        "missing_cells": overall["missing"],
        "not_applicable_cells": overall["not_applicable"],
        "search_cost.p50": (statistics.median(known_searches)
                            if known_searches else None),
        "search_cost.mean": (statistics.fmean(known_searches)
                             if known_searches else None),
        "search_cost.known_runs": len(known_searches),
        "search_cost.unknown_runs": len(searches) - len(known_searches),
        "reads_total": reads_total,
        "reads.known_runs": reads_known,
        "reads.unknown_runs": reads_unknown,
        "duplicate_reads_total": dup_total,
        "duplicate_reads.known_runs": dup_known,
        "duplicate_reads.unknown_runs": dup_unknown,
        "turns_mean": _mean_or_none(turns),
        "turns.known": turns_known,
        "turns.unknown": len(turns) - turns_known,
        "wall_seconds_mean": _mean_or_none(walls),
        "wall_seconds.known": walls_known,
        "wall_seconds.unknown": len(walls) - walls_known,
    }
    metrics["unknown_metrics"] = [name for name in DELTA_METRICS
                                  if metrics.get(name) is None]
    metrics["per_run"] = [
        {"run_id": r.get("run_id"),
         "cells": r.get("cells"),
         "search_cost": r.get("search_cost"),
         "turns": r.get("turns")}
        for r in report["runs"]]
    return metrics


def compare_arms(baseline, treatment, baseline_label="baseline",
                 treatment_label="treatment"):
    """Deterministic A/B table; deltas are treatment - baseline."""
    delta = {}
    for name in DELTA_METRICS:
        b = _metric_get(baseline, name)
        t = _metric_get(treatment, name)
        delta[name] = (t - b) if (b is not None and t is not None) else None
    flags = []
    caveats = []
    for label, arm in ((baseline_label, baseline), (treatment_label, treatment)):
        if not arm.get("runs"):
            flags.append("insufficient_evidence")
            caveats.append(f"{label}: no runs")
        elif not arm.get("graded_cells"):
            flags.append("insufficient_evidence")
            caveats.append(f"{label}: no graded cells")
        if arm.get("drifted_count"):
            flags.append("question_drifted")
            caveats.append(
                f"{label}: {arm['drifted_count']} drifted cell(s) excluded "
                "from grading")
        if arm.get("oracle_target_missing_count"):
            caveats.append(
                f"{label}: {arm['oracle_target_missing_count']} "
                "oracle_target_missing cell(s)")
        for name in arm.get("unknown_metrics", ()):
            caveats.append(f"{label}.{name}: unknown")
    flags = sorted(set(flags))
    return {
        "schema_version": SCHEMA_VERSION,
        "created_at": datetime.now(timezone.utc).isoformat(),
        "baseline": {"label": baseline_label, "metrics": baseline},
        "treatment": {"label": treatment_label, "metrics": treatment},
        "delta": delta,
        "flags": flags,
        "caveats": caveats,
    }


def _metric_get(arm, dotted):
    if dotted in arm:
        value = arm[dotted]
    else:
        value = arm
        for part in dotted.split("."):
            if not isinstance(value, dict):
                return None
            value = value.get(part)
    return value if isinstance(value, (int, float)) \
        and not isinstance(value, bool) else None


def _fmt(value):
    if value is None:
        return "unknown"
    if isinstance(value, float):
        return f"{value:.4f}".rstrip("0").rstrip(".")
    return str(value)


def _print_comparison(result):
    baseline = result["baseline"]["metrics"]
    treatment = result["treatment"]["metrics"]
    delta = result["delta"]
    print(f"{'metric':<26} {'baseline':>12} {'treatment':>12} {'delta':>12}")
    for name in DELTA_METRICS:
        print(f"{name:<26} {_fmt(_metric_get(baseline, name)):>12} "
              f"{_fmt(_metric_get(treatment, name)):>12} "
              f"{_fmt(delta[name]):>12}")
    for label, arm in (("baseline", baseline), ("treatment", treatment)):
        print(f"{label}: runs={arm['runs']} graded={arm['graded_cells']} "
              f"missing={arm['missing_cells']} "
              f"drifted={arm['drifted_count']}")
    for flag in result["flags"]:
        print(f"flag: {flag}")
    for caveat in result["caveats"]:
        print(f"caveat: {caveat}")


def _add_arm_args(parser):
    parser.add_argument("--questions", action="append", default=None,
                        help="question-bank JSON (repeatable; default: the "
                             "bundled bank)")
    parser.add_argument("--extra-questions", action="append", default=[],
                        help="additional bank JSON layered on top (repeatable)")
    parser.add_argument("--repo-dir", default=None,
                        help="checkout evidence pins and oracles resolve "
                             "against (default: the repository root)")


def _load_banks(args):
    paths = [Path(p) for p in (args.questions or [DEFAULT_QUESTIONS])]
    paths += [Path(p) for p in args.extra_questions]
    return [scorer.load_questions(path) for path in paths]


def _repo_dir(args):
    return Path(args.repo_dir).resolve() if args.repo_dir \
        else Path(__file__).resolve().parents[2]


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = parser.add_subparsers(dest="command", required=True)

    norm = sub.add_parser("normalize", help="session log -> --results run JSON")
    norm.add_argument("--log", action="append", required=True,
                      help="session log file (JSONL or JSON; repeatable)")
    norm.add_argument("--results", action="append", default=[],
                      help="existing --results file whose runs are carried "
                           "through unchanged (repeatable)")
    norm.add_argument("--out", required=True, help="output run-set JSON path")

    cmp_ = sub.add_parser("compare", help="A/B comparison of two run arms")
    _add_arm_args(cmp_)
    cmp_.add_argument("--baseline", action="append", required=True,
                      help="[results:|record:|log:]path, repeatable")
    cmp_.add_argument("--treatment", action="append", required=True,
                      help="[results:|record:|log:]path, repeatable")
    cmp_.add_argument("--baseline-label", default="baseline")
    cmp_.add_argument("--treatment-label", default="treatment")
    cmp_.add_argument("--json", action="store_true")
    cmp_.add_argument("--out", default=None,
                      help="also write the comparison JSON to this path")

    args = parser.parse_args(argv)

    if args.command == "normalize":
        runs = []
        for path in args.results:
            runs.extend(_load_results_runs(path))
        for path in args.log:
            runs.append(normalize_session(path))
        out = {"schema_version": SCHEMA_VERSION, "runs": runs}
        Path(args.out).write_text(
            json.dumps(out, ensure_ascii=False, indent=2, sort_keys=True)
            + "\n", encoding="utf-8")
        print(f"normalize: {len(runs)} run(s) -> {args.out}")
        return 0

    banks = _load_banks(args)
    repo_dir = _repo_dir(args)
    baseline_runs = load_arm(args.baseline)
    treatment_runs = load_arm(args.treatment)
    baseline = arm_summary(baseline_runs, banks, repo_dir)
    treatment = arm_summary(treatment_runs, banks, repo_dir)
    result = compare_arms(baseline, treatment,
                          baseline_label=args.baseline_label,
                          treatment_label=args.treatment_label)
    result["question_files"] = [str(p) for p in
                                (args.questions or [DEFAULT_QUESTIONS])
                                ] + [str(p) for p in args.extra_questions]
    result["repo_dir"] = str(repo_dir)
    text = json.dumps(result, ensure_ascii=False, indent=2, sort_keys=True)
    if args.out:
        Path(args.out).write_text(text + "\n", encoding="utf-8")
    if args.json:
        print(text)
    else:
        _print_comparison(result)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
