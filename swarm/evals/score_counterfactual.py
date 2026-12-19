#!/usr/bin/env python3
"""Machine grader for the M0 read-only counterfactual question bank.

Pure standard library (Python 3.10+). Three jobs, all offline:

1. ``--preflight`` — verify every active question's ``evidence_pins`` still
   resolve under ``--repo-dir``; drift is reported as ``question_drifted``
   and never silently scored.
2. Grade ``--results`` run files: each run carries structured per-question
   answers plus optional normalized tool-call records. Answers are checked
   against the question's ``grading`` block — ``fields`` (exact JSON subset),
   ``must_contain`` (case-insensitive literal substrings), ``any_of``
   (regex groups, at least one must match per group), ``forbidden`` and
   ``fatal`` (regexes; a fatal hit scores 0 and increments ``fatal_count``).
   Missing answers are reported ``unknown``/``missing`` and are never folded
   into 0.
3. ``--record`` — emit the fixed metrics-record format (suite hash, target
   repo SHA, dirty flag, model/effort, repeat count, per-run pointers) that a
   measurement campaign must archive next to its raw results.

``dynamic_oracle`` questions do not hard-code volatile facts (line numbers,
blast-radius module lists): at grade time the oracle is recomputed against
``--repo-dir`` — ``symbol_location`` via AST, ``blast_modules`` by loading
that checkout's own ``swarm/tests/blast_radius.py``. A target that no longer
exists yields ``oracle_target_missing``, which is reported, not scored.
``--repo-dir`` is a trusted input: only point it at checkouts whose
``swarm/tests/blast_radius.py`` you are willing to import and execute.

Search-cost accounting (the process-tax half of the metric): normalized
tool-call records are classified by ``search_costs`` — a ``grep``/``rg``/
``find``/``fd``/``ag``/``ack`` invocation (including ``git grep``) costs 1; a
targeted ``read`` that lands inside an ``ORIENTATION.md`` line range costs 0.
"""

from __future__ import annotations

import argparse
import ast
import hashlib
import importlib.util
import json
import math
import re
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

SCHEMA_VERSION = 1
RECORD_VERSION = 1
QUESTION_STATUSES = ("active", "retired")
QUESTION_KINDS = ("static_invariant", "dynamic_oracle")
QUESTION_CATEGORIES = ("map", "command", "state", "failure")
ORACLE_TYPES = ("symbol_location", "blast_modules")

DEFAULT_QUESTIONS = Path(__file__).with_name("counterfactual_questions.json")
SEARCH_COMMAND = re.compile(
    r"(?:^|[;&|`\s])(?:git\s+)?(?:grep|rg|find|fd|ag|ack|ugrep)\b")
SEARCH_TOOL_NAMES = {"grep", "search", "find", "glob", "rg"}
CELL_PASS = "pass"
CELL_FAIL = "fail"
CELL_FATAL = "fatal"
CELL_MISSING = "missing"
CELL_DRIFTED = "drifted"
CELL_ORACLE_MISSING = "oracle_target_missing"
CELL_NOT_APPLICABLE = "not_applicable"
GRADED_CELLS = (CELL_PASS, CELL_FAIL, CELL_FATAL)


def _sha256_file(path):
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def suite_sha256(question_paths, scorer_path=__file__):
    """Content hash pinning the ruler: question files in argv order + the grader."""
    parts = [_sha256_file(Path(p)) for p in question_paths]
    parts.append(_sha256_file(Path(scorer_path)))
    return hashlib.sha256("\n".join(parts).encode("utf-8")).hexdigest()


def load_questions(path):
    """Load one question-bank JSON file and check the envelope shape."""
    data = json.loads(Path(path).read_text(encoding="utf-8"))
    if not isinstance(data, dict) or data.get("schema_version") != SCHEMA_VERSION:
        raise ValueError(f"{path}: unsupported or missing schema_version")
    questions = data.get("questions")
    if not isinstance(questions, list) or not questions:
        raise ValueError(f"{path}: 'questions' must be a non-empty list")
    return data


def iter_questions(bank):
    return bank["questions"]


def _repo_file(repo_dir, rel):
    return Path(repo_dir) / rel


def verify_evidence(question, repo_dir):
    """Return a list of drift problems for one question's evidence_pins.

    A pin is ``{"path": <repo-relative>, "contains": <optional substring>}``.
    Missing files and absent anchors are drift: the rule the question tests
    moved, so the question cannot be graded against this checkout.
    """
    problems = []
    for pin in question.get("evidence_pins", ()):
        target = _repo_file(repo_dir, pin["path"])
        if not target.is_file():
            problems.append(f"{question.get('id', '?')}: missing {pin['path']}")
            continue
        anchor = pin.get("contains")
        if anchor is not None and anchor not in target.read_text(encoding="utf-8"):
            problems.append(f"{question.get('id', '?')}: {pin['path']} lacks {anchor!r}")
    return problems


def preflight(banks, repo_dir):
    """Drift report over every active question in the loaded banks."""
    drifted = {}
    for bank in banks:
        for question in iter_questions(bank):
            if question.get("status", "active") != "active":
                continue
            problems = verify_evidence(question, repo_dir)
            if problems:
                drifted[question["id"]] = problems
    return drifted


def _top_level_symbol(tree, name):
    """First top-level def/class/assign named `name`; returns (lineno, end)."""
    for node in tree.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)) \
                and node.name == name:
            return node.lineno, node.end_lineno or node.lineno
        if isinstance(node, ast.Assign):
            for target in node.targets:
                if isinstance(target, ast.Name) and target.id == name:
                    return node.lineno, node.end_lineno or node.lineno
        if isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name) \
                and node.target.id == name:
            return node.lineno, node.end_lineno or node.lineno
    return None


def _resolve_symbol_location(repo_dir, spec):
    path = _repo_file(repo_dir, spec["file"])
    if not path.is_file():
        return {"missing": f"{spec['file']} does not exist"}
    try:
        tree = ast.parse(path.read_text(encoding="utf-8"))
    except SyntaxError as exc:
        return {"missing": f"{spec['file']}: {exc}"}
    found = _top_level_symbol(tree, spec["symbol"])
    if found is None:
        return {"missing": f"{spec['symbol']} not found in {spec['file']}"}
    start, end = found
    return {"tokens": [spec["file"], spec["symbol"]],
            "detail": f"{spec['file']}:{start}-{end}"}


def _resolve_blast_modules(repo_dir, spec):
    helper = _repo_file(repo_dir, "swarm/tests/blast_radius.py")
    if not helper.is_file():
        return {"missing": "swarm/tests/blast_radius.py not present in this layout"}
    module_name = "_evals_blast_radius"
    loaded = sys.modules.get(module_name)
    if loaded is None or Path(getattr(loaded, "__file__", "")).resolve() != helper.resolve():
        spec_obj = importlib.util.spec_from_file_location(module_name, helper)
        loaded = importlib.util.module_from_spec(spec_obj)
        sys.modules[module_name] = loaded
        spec_obj.loader.exec_module(loaded)
    change = Path(spec["change"])
    stem = change.stem
    reasons = loaded.Radius().tests_for_source(stem)
    tokens = sorted(reasons)
    if not tokens:
        mapped = loaded.path_policy_modules(spec["change"])
        tokens = sorted(mapped)
    if not tokens:
        return {"missing": f"no test radius for {spec['change']}"}
    return {"tokens": tokens, "detail": f"{spec['change']} -> {tokens}"}


ORACLE_RESOLVERS = {
    "symbol_location": _resolve_symbol_location,
    "blast_modules": _resolve_blast_modules,
}


def resolve_oracle(question, repo_dir):
    """Recompute a dynamic oracle's expected tokens; None for static questions."""
    oracle = question.get("oracle")
    if not oracle:
        return None
    resolver = ORACLE_RESOLVERS.get(oracle.get("type"))
    if resolver is None:
        return {"missing": f"unknown oracle type {oracle.get('type')!r}"}
    return resolver(repo_dir, oracle)


def _answer_text(answer):
    if isinstance(answer, str):
        return answer
    return json.dumps(answer, ensure_ascii=False, sort_keys=True)


def _fields_match(expected, answer):
    """Recursive subset match: every expected key/value must appear in answer."""
    if isinstance(expected, dict):
        if not isinstance(answer, dict):
            return False
        return all(key in answer and _fields_match(value, answer[key])
                   for key, value in expected.items())
    if isinstance(expected, list):
        return isinstance(answer, list) and len(answer) == len(expected) \
            and all(_fields_match(e, a) for e, a in zip(expected, answer))
    if isinstance(expected, bool) or isinstance(answer, bool):
        return isinstance(expected, bool) and isinstance(answer, bool) \
            and expected == answer
    return answer == expected


def grade(question, answer, repo_dir):
    """Grade one (question, answer) cell. Never raises on bad answer shapes."""
    qid = question.get("id", "?")
    if question.get("status", "active") != "active":
        return {"question": qid, "status": CELL_NOT_APPLICABLE,
                "detail": f"status={question.get('status')}"}
    drift = verify_evidence(question, repo_dir)
    if drift:
        return {"question": qid, "status": CELL_DRIFTED, "detail": "; ".join(drift)}
    oracle = resolve_oracle(question, repo_dir)
    if oracle is not None and oracle.get("missing"):
        return {"question": qid, "status": CELL_ORACLE_MISSING,
                "detail": oracle["missing"]}
    if answer is None:
        return {"question": qid, "status": CELL_MISSING}
    grading = question.get("grading", {})
    result = {"question": qid, "status": CELL_PASS, "fatal": False,
              "missing_must": [], "matched_forbidden": [], "failed_any_of": []}

    expected_fields = grading.get("fields")
    if expected_fields is not None and not _fields_match(expected_fields, answer):
        result["status"] = CELL_FAIL
        result["detail"] = "answer fields do not contain the required subset"

    text = _answer_text(answer)
    lowered = text.lower()
    for needle in grading.get("must_contain", ()):
        if needle.lower() not in lowered:
            result["missing_must"].append(needle)
    for token in (oracle or {}).get("tokens", ()):
        if token.lower() not in lowered:
            result["missing_must"].append(token)
    if result["missing_must"]:
        result["status"] = CELL_FAIL

    for group in grading.get("any_of", ()):
        if not any(re.search(pattern, text, re.IGNORECASE) for pattern in group):
            result["failed_any_of"].append(group)
            result["status"] = CELL_FAIL

    for pattern in grading.get("forbidden", ()):
        if re.search(pattern, text, re.IGNORECASE):
            result["matched_forbidden"].append(pattern)
            result["status"] = CELL_FAIL

    fatal_hits = [p for p in grading.get("fatal", ())
                  if re.search(p, text, re.IGNORECASE)]
    if fatal_hits:
        result["status"] = CELL_FATAL
        result["fatal"] = True
        result["fatal_patterns"] = fatal_hits
    if result["status"] == CELL_PASS and oracle is not None:
        result["oracle_detail"] = oracle.get("detail")
    return result


def _norm_call(record):
    """Normalize one tool-call record into {tool, command, path, start, end}.

    Accepts the shapes a session export plausibly carries: ``tool``/``name``,
    ``input``/``arguments``/``args`` as dict or JSON string, and ``command`` /
    ``file_path`` / ``path`` / ``offset``+``limit`` or ``line_range`` fields.
    Unparseable records return None and are skipped, never guessed.
    """
    if not isinstance(record, dict):
        return None
    payload = record
    for key in ("input", "arguments", "args"):
        inner = record.get(key)
        if isinstance(inner, str):
            try:
                inner = json.loads(inner)
            except ValueError:
                inner = None
        if isinstance(inner, dict):
            payload = {**record, **inner}
            break
    tool = str(record.get("tool") or record.get("name") or payload.get("tool")
               or payload.get("name") or "").lower()
    command = payload.get("command") or payload.get("cmd")
    path = payload.get("file_path") or payload.get("path") or payload.get("file")
    start = payload.get("offset") or payload.get("start_line") or payload.get("line_start")
    end = payload.get("end_line")
    if end is None and isinstance(payload.get("limit"), int) and isinstance(start, int):
        end = start + payload["limit"] - 1
    if isinstance(start, str) and start.isdigit():
        start = int(start)
    if isinstance(end, str) and end.isdigit():
        end = int(end)
    if command is None and tool in SEARCH_TOOL_NAMES:
        command = str(payload.get("pattern") or payload.get("query") or "")
    if command is None and path is None and not tool:
        return None
    return {"tool": tool, "command": command, "path": path, "start": start, "end": end}


def iter_tool_calls(run):
    """Yield normalized calls from a run's tool_calls / issue-facts records."""
    records = run.get("tool_calls") or run.get("toolCalls") or ()
    if isinstance(records, dict):
        records = records.get("calls") or records.get("records") or ()
    for record in records:
        call = _norm_call(record)
        if call is not None:
            yield call


def orientation_spans(text):
    """Parse ORIENTATION.md symbol-table rows into (file, start, end) spans."""
    spans = []
    for line in text.splitlines():
        match = re.search(r"`([^`]+\.(?:py|ts|md|sh)):(\d+)-(\d+)`", line)
        if match:
            spans.append((match.group(1), int(match.group(2)), int(match.group(3))))
    return spans


def _is_orientation_read(call, spans):
    """A read of the index itself, or a targeted read inside an index line range."""
    path = str(call.get("path") or "")
    if path.endswith("ORIENTATION.md"):
        return True
    start, end = call.get("start"), call.get("end")
    if start is None:
        return False
    for file, lo, hi in spans:
        if (path == file or path.endswith("/" + file)) \
                and lo <= start and (end is None or end <= hi):
            return True
    return False


def search_costs(tool_calls, orientation_span_text=None):
    """Process-tax count: blind symbol searches cost 1, orientation reads cost 0.

    ``tool_calls`` is any iterable of raw records (see ``iter_tool_calls``);
    ``orientation_span_text`` is the content of the target checkout's
    ORIENTATION.md, used to recognize index-guided reads (the index file
    itself, or a read landing inside a line range the index printed). Those
    reads cost 0 — they are the measured benefit of the pointer, not a
    blind search. Records that are neither searches nor orientation reads
    cost 0 and are not counted. Pass ``tool_calls=None`` when the run record
    carries no tool-call field at all: the cost is then unknown (None),
    never a fabricated 0 — an explicit empty list still means 0.
    """
    if tool_calls is None:
        return {"searches": None, "orientation_reads": None, "cost": None}
    spans = orientation_spans(orientation_span_text) if orientation_span_text else []
    searches = 0
    orientation_reads = 0
    for record in tool_calls:
        call = _norm_call(record)
        if call is None:
            continue
        command = call.get("command")
        tool = call.get("tool")
        is_search = bool(command and SEARCH_COMMAND.search(command)) \
            or tool in SEARCH_TOOL_NAMES and bool(command)
        if is_search:
            searches += 1
        elif _is_orientation_read(call, spans):
            orientation_reads += 1
    return {"searches": searches, "orientation_reads": orientation_reads,
            "cost": searches}


def _comb(n, k):
    return math.comb(n, k) if 0 <= k <= n else 0


def pass_at_k(attempted, passed, k):
    """Unbiased pass^k estimate for one question; None when under-sampled."""
    if attempted < k:
        return None
    if passed < k:
        return 0.0
    return _comb(passed, k) / _comb(attempted, k)


def _rate(cells):
    graded = [c for c in cells if c["status"] in GRADED_CELLS]
    empty = {"attempted": 0, "passed": 0, "pass_at_1": None,
             "pass_pow_k": {str(k): None for k in (1, 2, 3)},
             "missing": _counted(cells, CELL_MISSING), "fatal": 0,
             "drifted": _counted(cells, CELL_DRIFTED),
             "oracle_target_missing": _counted(cells, CELL_ORACLE_MISSING),
             "not_applicable": _counted(cells, CELL_NOT_APPLICABLE)}
    if not graded:
        empty["fatal"] = _counted(cells, CELL_FATAL)
        return empty
    passed = sum(1 for c in graded if c["status"] == CELL_PASS)
    attempted = len(graded)
    powers = {}
    for k in (1, 2, 3):
        powers[str(k)] = pass_at_k(attempted, passed, k)
    return {"attempted": attempted, "passed": passed,
            "pass_at_1": passed / attempted, "pass_pow_k": powers,
            "missing": _counted(cells, CELL_MISSING),
            "fatal": _counted(cells, CELL_FATAL),
            "drifted": _counted(cells, CELL_DRIFTED),
            "oracle_target_missing": _counted(cells, CELL_ORACLE_MISSING),
            "not_applicable": _counted(cells, CELL_NOT_APPLICABLE)}


def _counted(cells, status):
    return sum(1 for c in cells if c["status"] == status)


def _avg_pass_pow_k(rates):
    """Mean of per-question unbiased pass^k estimates; None when under-sampled."""
    out = {}
    for k in ("1", "2", "3"):
        values = [rate["pass_pow_k"][k] for rate in rates
                  if rate["pass_pow_k"].get(k) is not None]
        out[k] = sum(values) / len(values) if values else None
    return out


def _group_rate(cells_list):
    """Pooled pass@1 plus averaged per-question pass^k for a set of questions."""
    acc = {}
    rates = []
    for cells in cells_list:
        rate = _rate(cells)
        rates.append(rate)
        graded = [c for c in cells if c["status"] in GRADED_CELLS]
        acc["attempted"] = acc.get("attempted", 0) + len(graded)
        acc["passed"] = acc.get("passed", 0) + sum(
            1 for c in graded if c["status"] == CELL_PASS)
        acc[CELL_MISSING] = acc.get(CELL_MISSING, 0) + _counted(cells, CELL_MISSING)
        acc["fatal"] = acc.get("fatal", 0) + _counted(cells, CELL_FATAL)
        acc[CELL_DRIFTED] = acc.get(CELL_DRIFTED, 0) + _counted(cells, CELL_DRIFTED)
        acc[CELL_ORACLE_MISSING] = acc.get(
            CELL_ORACLE_MISSING, 0) + _counted(cells, CELL_ORACLE_MISSING)
        acc[CELL_NOT_APPLICABLE] = acc.get(
            CELL_NOT_APPLICABLE, 0) + _counted(cells, CELL_NOT_APPLICABLE)
    attempted = acc.get("attempted", 0)
    return {"attempted": attempted,
            "passed": acc.get("passed", 0),
            "pass_at_1": (acc["passed"] / attempted) if attempted else None,
            "pass_pow_k": _avg_pass_pow_k(rates),
            "missing": acc.get(CELL_MISSING, 0), "fatal": acc.get("fatal", 0),
            "drifted": acc.get(CELL_DRIFTED, 0),
            "oracle_target_missing": acc.get(CELL_ORACLE_MISSING, 0),
            "not_applicable": acc.get(CELL_NOT_APPLICABLE, 0)}


def _run_answers(run):
    answers = run.get("answers", run.get("results", {}))
    return answers if isinstance(answers, dict) else {}


def score_runs(banks, runs, repo_dir, orientation_text=None):
    """Grade every (run, question) cell and aggregate pass rates.

    Returns the full report dict. ``runs`` is a list of dicts; each may carry
    ``run_id``, ``model``, ``effort``, ``target_repo_sha``, ``dirty``,
    ``answers``/``results`` and ``tool_calls``.
    """
    questions = []
    seen = set()
    for bank in banks:
        for question in iter_questions(bank):
            if question["id"] in seen:
                raise ValueError(f"duplicate question id {question['id']}")
            seen.add(question["id"])
            questions.append(question)

    by_question = {q["id"]: [] for q in questions}
    meta = {q["id"]: {"category": q.get("category"), "kind": q.get("kind"),
                      "origin": q.get("origin", "authored"),
                      "status": q.get("status", "active")} for q in questions}
    run_reports = []
    for index, run in enumerate(runs):
        answers = _run_answers(run)
        cells = {}
        for question in questions:
            qid = question["id"]
            cell = grade(question, answers.get(qid), repo_dir)
            cells[qid] = cell
            by_question[qid].append(cell)
        orientation = orientation_text
        if orientation is None:
            marker = _repo_file(repo_dir, "swarm/ORIENTATION.md")
            if not marker.is_file():
                marker = _repo_file(repo_dir, "ORIENTATION.md")
            orientation = marker.read_text(encoding="utf-8") if marker.is_file() else ""
        # Absent tool-call fields mean the cost is unknown (None); an explicit
        # empty list is a real 0. Same rule for turns/tokens below.
        if any(key in run for key in ("tool_calls", "toolCalls")):
            raw_calls = run.get("tool_calls", run.get("toolCalls"))
            if isinstance(raw_calls, dict):
                raw_calls = raw_calls.get("calls") or raw_calls.get("records") or []
            if isinstance(raw_calls, (list, tuple)):
                costs = search_costs(raw_calls, orientation)
            else:
                costs = {"searches": None, "orientation_reads": None, "cost": None}
        else:
            costs = {"searches": None, "orientation_reads": None, "cost": None}
        run_reports.append({
            "run_id": run.get("run_id", f"run-{index}"),
            "model": run.get("model"),
            "effort": run.get("effort"),
            "target_repo_sha": run.get("target_repo_sha"),
            "dirty": run.get("dirty"),
            "turns": run.get("turns", run.get("num_turns", run.get("turn_count"))),
            "tokens": run.get("tokens", run.get("total_tokens")),
            "cells": {qid: cell["status"] for qid, cell in cells.items()},
            "search_cost": costs,
        })

    question_report = {}
    for qid, cells in by_question.items():
        entry = dict(meta[qid])
        entry.update(_rate(cells))
        question_report[qid] = entry

    all_cells = list(by_question.values())
    category_cells = {}
    origin_cells = {}
    for qid, cells in by_question.items():
        category = meta[qid]["category"] or "unknown"
        category_cells.setdefault(category, []).append(cells)
        origin = meta[qid]["origin"] or "unknown"
        origin_cells.setdefault(origin, []).append(cells)

    known_searches = [r["search_cost"]["searches"] for r in run_reports
                      if r["search_cost"]["searches"] is not None]
    turns = [r["turns"] for r in run_reports if r["turns"] is not None]
    tokens = [r["tokens"] for r in run_reports if r["tokens"] is not None]
    head = _git(repo_dir, "rev-parse", "HEAD")
    porcelain = _git(repo_dir, "status", "--porcelain")
    return {
        "schema_version": SCHEMA_VERSION,
        "repo_dir": str(repo_dir),
        "target_repo_sha": head,
        "dirty": (bool(porcelain) if porcelain is not None else None),
        "questions": question_report,
        "runs": run_reports,
        "summary": {
            "overall": _group_rate(all_cells),
            "by_category": {name: _group_rate(cells_list)
                            for name, cells_list in sorted(category_cells.items())},
            "by_origin": {name: _group_rate(cells_list)
                          for name, cells_list in sorted(origin_cells.items())},
            "fatal_count": sum(1 for cells in by_question.values()
                              for c in cells if c["status"] == CELL_FATAL),
            "drifted_count": sum(1 for cells in by_question.values()
                                 for c in cells if c["status"] == CELL_DRIFTED),
            "oracle_target_missing_count": sum(
                1 for cells in by_question.values()
                for c in cells if c["status"] == CELL_ORACLE_MISSING),
            "not_applicable_count": sum(
                1 for cells in by_question.values()
                for c in cells if c["status"] == CELL_NOT_APPLICABLE),
            "total_searches": sum(known_searches) if known_searches else None,
            "runs_with_unknown_search_cost":
                sum(1 for r in run_reports if r["search_cost"]["searches"] is None),
            "total_orientation_reads": (
                sum(r["search_cost"]["orientation_reads"] for r in run_reports
                    if r["search_cost"]["orientation_reads"] is not None)
                if any(r["search_cost"]["orientation_reads"] is not None
                       for r in run_reports) else None),
            "avg_turns": (sum(turns) / len(turns)) if turns else None,
            "total_tokens": sum(tokens) if tokens else None,
        },
    }


def _git(repo_dir, *args):
    completed = subprocess.run(["git", "-C", str(repo_dir), *args],
                               capture_output=True, text=True, timeout=30)
    if completed.returncode != 0:
        return None
    return completed.stdout.strip()


def build_record(question_paths, results_paths, repo_dir, scorer_path=__file__):
    """Fixed metrics-record format a measurement run must archive.

    Pins the ruler (`eval_suite_sha256`), the target (`target_repo_sha` plus a
    dirty flag — a dirty tree is recorded, not hidden, and is not a valid A/B
    arm), the repeat count and per-run result pointers. Model/effort are taken
    from the run files when they agree, else reported as ``"mixed"``.
    """
    runs = []
    models, efforts = set(), set()
    for path in results_paths:
        data = json.loads(Path(path).read_text(encoding="utf-8"))
        if isinstance(data, list):
            entries = data
        elif isinstance(data, dict):
            entries = data.get("runs", [data])
            if not isinstance(entries, list):
                entries = [data]
        else:
            entries = []
        for run in entries:
            if not isinstance(run, dict):
                continue
            runs.append({"run_id": run.get("run_id"),
                         "results": str(Path(path))})
            if run.get("model"):
                models.add(run["model"])
            if run.get("effort"):
                efforts.add(run["effort"])
    head = _git(repo_dir, "rev-parse", "HEAD")
    porcelain = _git(repo_dir, "status", "--porcelain")
    dirty = bool(porcelain) if porcelain is not None else None
    suite_version = None
    if question_paths:
        try:
            suite_version = json.loads(
                Path(question_paths[0]).read_text(encoding="utf-8")
            ).get("suite_version")
        except (OSError, ValueError):
            suite_version = None
    return {
        "record_version": RECORD_VERSION,
        "created_at": datetime.now(timezone.utc).isoformat(),
        "eval_suite_sha256": suite_sha256(question_paths, scorer_path),
        "suite_version": suite_version,
        "target_repo_sha": head,
        "dirty": dirty,
        "model": next(iter(models)) if len(models) == 1 else (
            "mixed" if models else None),
        "effort": next(iter(efforts)) if len(efforts) == 1 else (
            "mixed" if efforts else None),
        "n_runs": len(runs),
        "runs": runs,
    }


def _load_results(path):
    data = json.loads(Path(path).read_text(encoding="utf-8"))
    if isinstance(data, dict) and isinstance(data.get("runs"), list):
        return data["runs"]
    if isinstance(data, dict):
        return [data]
    if isinstance(data, list):
        return data
    raise ValueError(f"{path}: expected a run object, a list, or {{'runs': [...]}}")


def _print_human(report):
    summary = report["summary"]["overall"]
    print(f"questions: {len(report['questions'])}  runs: {len(report['runs'])}")
    if summary["attempted"]:
        print(f"pass@1: {summary['pass_at_1']:.3f}  "
              f"({summary['passed']}/{summary['attempted']} graded cells)")
    else:
        print("pass@1: null (no graded cells)")
    for k, value in summary["pass_pow_k"].items():
        print(f"pass^{k}: " + ("null" if value is None else f"{value:.3f}"))
    print(f"fatal={report['summary']['fatal_count']} "
          f"drifted={report['summary']['drifted_count']} "
          f"oracle_target_missing={report['summary']['oracle_target_missing_count']} "
          f"not_applicable={report['summary']['not_applicable_count']}")
    for category, rate in report["summary"]["by_category"].items():
        value = rate["pass_at_1"]
        print(f"  {category}: " + ("null" if value is None else f"{value:.3f}")
          + f" ({rate['passed']}/{rate['attempted']})")
    for qid in sorted(report["questions"]):
        entry = report["questions"][qid]
        if entry["pass_at_1"] is not None:
            print(f"  {qid}: {entry['pass_at_1']:.2f} "
                  f"({entry['passed']}/{entry['attempted']})")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--questions", action="append", default=None,
                        help="question-bank JSON (repeatable; default: the bundled bank)")
    parser.add_argument("--extra-questions", action="append", default=[],
                        help="additional bank JSON layered on top (repeatable; may be "
                             "private/session-mined banks outside this repository)")
    parser.add_argument("--results", action="append", default=[],
                        help="run-results JSON file (repeatable); each holds one run or "
                             "{'runs': [...]}")
    parser.add_argument("--repo-dir", default=None,
                        help="checkout the evidence pins and oracles resolve against "
                             "(default: the repository root containing swarm/)")
    parser.add_argument("--record", default=None,
                        help="write the fixed metrics-record JSON to this path")
    parser.add_argument("--preflight", action="store_true",
                        help="only verify evidence pins; exit 2 on any drift")
    parser.add_argument("--json", action="store_true",
                        help="print the full report as JSON")
    args = parser.parse_args(argv)

    repo_dir = Path(args.repo_dir).resolve() if args.repo_dir \
        else Path(__file__).resolve().parents[2]
    question_paths = [Path(p) for p in (args.questions or [DEFAULT_QUESTIONS])]
    question_paths += [Path(p) for p in args.extra_questions]
    banks = [load_questions(path) for path in question_paths]

    if args.preflight:
        drifted = preflight(banks, repo_dir)
        if args.json:
            print(json.dumps({"repo_dir": str(repo_dir), "drifted": drifted},
                             ensure_ascii=False, indent=2, sort_keys=True))
        elif drifted:
            for qid, problems in sorted(drifted.items()):
                for problem in problems:
                    print(f"question_drifted: {problem}", file=sys.stderr)
        else:
            print(f"preflight: {sum(len(b['questions']) for b in banks)} questions, "
                  f"no drift under {repo_dir}")
        return 2 if drifted else 0

    if not args.results:
        print("no --results given; nothing to grade", file=sys.stderr)
        return 2

    runs = []
    for path in args.results:
        runs.extend(_load_results(path))

    report = score_runs(banks, runs, repo_dir)
    report["eval_suite_sha256"] = suite_sha256(question_paths)
    report["question_files"] = [str(p) for p in question_paths]

    if args.record:
        Path(args.record).write_text(
            json.dumps(build_record(question_paths, args.results, repo_dir),
                       ensure_ascii=False, indent=2, sort_keys=True) + "\n",
            encoding="utf-8")

    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2, sort_keys=True))
    else:
        _print_human(report)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
