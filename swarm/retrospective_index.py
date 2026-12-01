"""Index retrospective reports and answer what the same verification metric later measured.

Why this exists (issue #118): the retrospective pipeline had no outbox. `report.json` is validated,
written into one archive directory, and then nothing can answer two questions a reviewer actually
asks — "which retrospectives exist for issue N, and do they still hold?" and "this finding proposed
`bare sync calls: 0`; what did the later report measure?" The report's `proposal.verification_metric`
was only ever checked for *containing a number*; nothing consumed it.

Two entry points, both mechanical:

  * **`record`** — one call appends one line per retrospective attempt to
    `<archive root>/retrospective-index.jsonl` (append-only, one JSON line per decision). The line
    carries the issue, the full `<repoId>::<path>` worktree selector, the `report.json` and
    `issue-facts.json` digests, `completeness.verdict`, the finding count and severity histogram,
    `generated_at`, `recorded_at` and the report directory. A second attempt at the same issue
    appends a second line; nothing is ever rewritten, so a retry cannot erase the attempt it
    replaced.
  * **`reports` / `metrics`** — read-only queries over those lines. `metrics` lists the
    `verification_metric` text every verified report declares and puts the same metric's declared
    numbers and `measured_waste` side by side across reports. It lists and compares; it does **not**
    decide whether a metric was met, whether a change is an improvement, or why a number moved.

Why a separate index file instead of `delivery_archive`'s `index.jsonl`: that index is the delivery
contract, its rows are `kind: "archive"|"none"`, and `lookup` answers a four-state question about a
*directory and its manifest*. Adding report rows to it would make `lookup` read retrospective rows as
missing directories — a behaviour change to an existing contract. So the naming/registration
vocabulary is shared and the file is not: this module writes through `delivery_archive._append` (same
single-write-under-lock append, same read-back inside the lock) and speaks the same four states.

Four states, never collapsed into two (the same rule as `delivery_archive.lookup`):

| state | meaning |
| --- | --- |
| `archived` | every matching row reads back at its recorded digests |
| `unverified` | a matching row no longer reads back (`unreadable` / `mismatch`), or the index holds a line that cannot be parsed |
| `none` | a `kind: "retrospective-none"` declaration exists, with its reason |
| `unknown` | nothing was ever declared for that key |

A row states its own problem, so "the report is gone" and "there is no report" stay different facts:

| row state | meaning |
| --- | --- |
| `ok` | both files read and match the recorded digests |
| `unreadable` | a file named by the row cannot be read (`report_missing`, `facts_missing`, ...) |
| `mismatch` | a file reads but its digest is not the recorded one |

A corrupt index line is kept and counted with its **line number** (`skipped: [{line, reason}]`); it is
never dropped silently, and while one exists no key can claim `archived` — an unparsable line cannot
be attributed to a key, so absence is not provable either. A torn tail (a crash fragment) is reported
as `tail_incomplete` in addition.

Not in scope, on purpose: cross-issue trends, scores, rankings and causality (design §7), repairing or
rewriting an index line, and writing anything a report proposed. `record` also does not replace
`issue_retrospective_report.py`: run the validator first (SKILL.md §4), then register the report it
accepted.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from datetime import datetime, timezone
from pathlib import Path

import issue_retrospective_report as validator
from coordinator_io import canonical, digest, now, parse, path, require
# The index vocabulary is shared with the delivery archive on purpose: the four state names, the
# `<repoId>::<path>` selector rule and the single-write append must not fork, or two indexes answer
# "is it archived" differently. `_append` is reused (not copied) so the lock, the one-write-per-line
# rule, the fsync and the read-back stay in one implementation; `_matches` is the one key-matching
# rule (a bare path selector answers like the full form in both indexes).
from delivery_archive import (ARCHIVED, NONE, UNKNOWN, UNVERIFIED, _append, _matches,
                              root_directory, stored_worktree, worktree_selector)

INDEX = "retrospective-index.jsonl"
KIND = "retrospective"
DECLARED = "retrospective-none"
SCHEMA_VERSION = 1
REPORT = "report.json"
FACTS = "issue-facts.json"
VERDICTS = ("complete", "partial")

OK, UNREADABLE, MISMATCH = "ok", "unreadable", "mismatch"

# What a `measured_waste` block may carry. Comparing field names is the whole "what moved" answer;
# none of these is interpreted as good, bad or causal. `source` is in the list because the validator
# treats "timed from the facts" and "timed from a slice" as different claims, so a report that drops it
# changed something a reviewer has to see.
WASTE_FIELDS = ("turns", "wall_seconds", "kind", "impact", "basis", "source")
NUMBER = re.compile(r"\d+(?:\.\d+)?")
SHA256 = re.compile(r"[0-9a-f]{64}")


def _text(value):
    return isinstance(value, str) and value.strip() != ""


def _root(value):
    return root_directory(value)


def _within(root, directory):
    try:
        directory.relative_to(root)
    except ValueError:
        return False
    return True


def _key_text(issue, worktree):
    parts = []
    if issue is not None:
        parts.append(f"issue {issue}")
    if worktree is not None:
        parts.append(f"worktree {worktree}")
    return " / ".join(parts)


def _label(root, directory):
    """The report directory relative to the archive root, which is what names a second attempt."""
    return str(directory.relative_to(root))


def _file(root, row, block):
    """The file one row's `{name, sha256, bytes}` block points at; the name may never escape."""
    if not isinstance(block, dict):
        return None, "not_an_object"
    name = block.get("name")
    if not _text(name) or "/" in name or "\\" in name or name in (".", ".."):
        return None, "name_invalid"
    directory = Path(str(row.get("path") or ""))
    if not str(row.get("path") or "") or not directory.is_absolute():
        return None, "path_invalid"
    return directory / name, None


def _verify(root, row):
    """Read the files back and compare the recorded digests; a row alone is never evidence.

    Returns `(state, reasons, document)`. `document` is the parsed `report.json` only when both files
    read back at their recorded digests — reporting a metric out of a file that no longer matches its
    digest would launder whatever it now says.
    """
    reasons, states = [], []
    document, raw_report = None, None
    for block_name in ("report", "facts"):
        target, problem = _file(root, row, row.get(block_name))
        if problem is not None:
            states.append(UNREADABLE)
            reasons.append(f"{block_name}_{problem}")
            continue
        try:
            raw = target.read_bytes()
        except FileNotFoundError:
            states.append(UNREADABLE)
            reasons.append(f"{block_name}_missing")
            continue
        except OSError:
            states.append(UNREADABLE)
            reasons.append(f"{block_name}_unreadable")
            continue
        recorded = (row.get(block_name) or {}).get("sha256")
        if digest(raw) != recorded:
            states.append(MISMATCH)
            reasons.append(f"{block_name}_sha256_mismatch")
            continue
        if block_name == "report":
            raw_report = raw
    if raw_report is not None:
        try:
            document = parse(raw_report.decode("utf-8"))
        except (UnicodeDecodeError, ValueError):
            states.append(UNREADABLE)
            reasons.append("report_unparsable")
            document = None
    if MISMATCH in states:
        return MISMATCH, reasons, None
    if states:
        return UNREADABLE, reasons, None
    return OK, reasons, document


def _findings_summary(report):
    """Count plus severity histogram. A severity with no finding is absent, not recorded as 0."""
    findings = report.get("findings") if isinstance(report.get("findings"), list) else []
    by_severity = {}
    for finding in findings:
        severity = finding.get("severity") if isinstance(finding, dict) else None
        if isinstance(severity, str) and severity:
            by_severity[severity] = by_severity.get(severity, 0) + 1
    return {"count": len(findings), "by_severity": by_severity}


def _read_rows(root):
    """Parsed rows with their 1-based line number, plus the lines that could not be used.

    Deliberately more tolerant than `delivery_archive._read_index`, which raises on a mid-file bad
    line: this query must survive a corrupt line and *name* it, because reporting "no report for this
    issue" when the record might be the corrupt line is the failure this module exists to avoid.
    """
    target = root / INDEX
    if not target.exists():
        return [], [], False
    raw = target.read_bytes()
    if not raw:
        return [], [], False
    lines = raw.split(b"\n")
    terminated = raw.endswith(b"\n")
    body = lines[:-1] if terminated else lines
    rows, skipped = [], []
    tail_incomplete = not terminated
    for number, line in enumerate(body, 1):
        if not line.strip():
            continue
        problem = None
        try:
            row = json.loads(line.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            row, problem = None, "unparsable"
        if problem is None and not isinstance(row, dict):
            problem = "not_an_object"
        if problem is None and row.get("kind") not in (KIND, DECLARED):
            # A row from the delivery index appended into this file is a wrong-file append; keeping
            # its line number is what makes it findable instead of looking like an empty index.
            problem = "not_a_retrospective_row"
        if problem is None and row.get("schema_version") != SCHEMA_VERSION:
            problem = "schema_version"
        if problem is not None:
            skipped.append({"line": number, "reason": problem})
            continue
        rows.append(dict(row, line=number))
    return rows, skipped, tail_incomplete


def _collect(root, issue, worktree):
    root = _root(root)
    require(issue is not None or worktree is not None, "retrospective_lookup_key_required")
    if worktree is not None:
        worktree_selector(worktree)
    rows, skipped, tail_incomplete = _read_rows(root)
    matched = [row for row in rows if _matches(row, issue, worktree)]
    listed, none_declared, broken = [], [], []
    for row in matched:
        if row.get("kind") == DECLARED:
            none_declared.append({"reason": row.get("reason"), "recorded_at": row.get("recorded_at"),
                                  "line": row["line"]})
            continue
        state, reasons, document = _verify(root, row)
        record = {"line": row["line"], "path": row.get("path"), "attempt": row.get("attempt"),
                  "issue": row.get("issue"), "worktree": row.get("worktree"),
                  "generated_at": row.get("generated_at"), "recorded_at": row.get("recorded_at"),
                  "completeness": row.get("completeness"), "findings": row.get("findings"),
                  "report": row.get("report"), "facts": row.get("facts"),
                  "state": state, "reasons": reasons}
        if state == OK:
            record["_document"] = document
            listed.append(record)
        else:
            broken.append(record)
    key = _key_text(issue, worktree)
    if broken or skipped or tail_incomplete:
        state = UNVERIFIED
        # Both faults are named: a row that no longer reads back and an index line that cannot be
        # parsed are different problems, and hiding the skipped line behind the row would leave a
        # corrupt record undiscoverable in the one string a caller reads.
        problems = list(broken[0]["reasons"][:1]) if broken else []
        if skipped:
            problems.append("skipped index line(s) " + ", ".join(
                f"{item['line']} ({item['reason']})" for item in skipped))
        if tail_incomplete:
            problems.append("index tail incomplete")
        answer = f"unverified ({'; '.join(problems or ['index_unusable'])})"
    elif listed:
        state = ARCHIVED
        answer = f"archived: {len(listed)} report(s) for {key}"
    elif none_declared:
        state = NONE
        answer = f"none ({none_declared[-1]['reason']})"
    else:
        state = UNKNOWN
        answer = f"unknown (no retrospective report registered for {key})"
    return {"ok": state != UNKNOWN, "state": state, "answer": answer, "reports": listed,
            "unverified": broken, "none": none_declared, "skipped": skipped,
            "tail_incomplete": tail_incomplete}


def reports(root, *, issue=None, worktree=None):
    """Reverse lookup by issue number or worktree selector; never by parsing a directory name."""
    result = _collect(root, issue, worktree)
    result["reports"] = [{k: v for k, v in record.items() if k != "_document"}
                         for record in result["reports"]]
    return result


def _declared_numbers(text):
    """Every number in the metric text, in order, as strings.

    Quoted, not interpreted: "search calls before first edit: <= 3" and "failed runs: 0" are both
    just numbers here. Picking one of them as "the threshold" would be a judgement this module is
    forbidden to make, and the two reports being compared may phrase the same metric differently.
    """
    return NUMBER.findall(text)


def _order_key(observation):
    """Later means a later `generated_at`; the index line breaks ties, so order is total."""
    try:
        moment = datetime.fromisoformat(str(observation["generated_at"]).replace("Z", "+00:00"))
        if moment.tzinfo is None:
            moment = moment.replace(tzinfo=timezone.utc)
    except (TypeError, ValueError):
        moment = datetime.min.replace(tzinfo=timezone.utc)
    return (moment, observation["line"])


def _observed(record, finding):
    proposal = finding.get("proposal") if isinstance(finding.get("proposal"), dict) else {}
    text = " ".join(str(proposal.get("verification_metric") or "").split())
    return {"text": text, "issue": record["issue"], "attempt": record["attempt"],
            "path": record["path"], "line": record["line"],
            "generated_at": record["generated_at"], "finding": finding.get("id"),
            "severity": finding.get("severity"),
            "declared_numbers": _declared_numbers(text),
            "measured_waste": finding.get("measured_waste")}


def _change_fields(before, after):
    fields = []
    if before["declared_numbers"] != after["declared_numbers"]:
        fields.append("declared_numbers")
    left, right = before.get("measured_waste"), after.get("measured_waste")
    if not isinstance(left, dict) or not isinstance(right, dict):
        if left != right:
            fields.append("measured_waste")
        return fields
    for name in WASTE_FIELDS:
        if left.get(name) != right.get(name):
            fields.append(f"measured_waste.{name}")
    return fields


def _brief(observation):
    return {"generated_at": observation["generated_at"], "attempt": observation["attempt"],
            "finding": observation["finding"], "severity": observation["severity"],
            "declared_numbers": observation["declared_numbers"],
            "measured_waste": observation["measured_waste"]}


def metrics(root, *, issue=None, worktree=None, metric=None):
    """List every declared `verification_metric`, with the same metric's values across reports.

    `metric` is a case-insensitive text fragment. The result has no verdict, score or ranking: it
    says which numbers each report declared and what each report measured, and which fields differ
    between consecutive reports of the same metric. Why they differ is the reviewer's question.
    """
    collected = _collect(root, issue, worktree)
    groups = {}
    for record in collected["reports"]:
        document = record["_document"]
        findings = document.get("findings") if isinstance(document.get("findings"), list) else []
        for finding in findings:
            if not isinstance(finding, dict):
                continue
            observation = _observed(record, finding)
            if not observation["text"]:
                continue
            if metric and metric.casefold() not in observation["text"].casefold():
                continue
            groups.setdefault(observation["text"], []).append(observation)
    ordered, changes = {}, []
    for text, observations in groups.items():
        observations.sort(key=_order_key)
        ordered[text] = observations
        for before, after in zip(observations, observations[1:]):
            fields = _change_fields(before, after)
            if fields:
                changes.append({"metric": text, "fields": fields,
                                "from": _brief(before), "to": _brief(after)})
    verified = len(collected["reports"])
    scope = f" matching {metric!r}" if metric else ""
    answer = (f"{collected['answer']}; {len(ordered)} metric(s){scope} over {verified} "
              f"verified report(s)")
    detail = [{"text": text, "observations": observations} for text, observations in ordered.items()]
    return {"ok": collected["ok"], "state": collected["state"], "answer": answer,
            "filter": metric, "metrics": detail, "changes": changes,
            "unverified": collected["unverified"], "skipped": collected["skipped"],
            "tail_incomplete": collected["tail_incomplete"]}


def record(root, *, issue, worktree, directory, attempt=None):
    """Register one retrospective report directory; returns the receipt for the line appended.

    The digests and the summary are read out of the files, never taken from the caller: an index line
    that says what the caller claimed would answer questions about a claim, not about the archive.
    The subset checked here is the part the index depends on (identity, verdict, findings, provenance);
    `issue_retrospective_report.py` remains the validator that decides a report is acceptable.
    """
    root = _root(root)
    worktree = stored_worktree(worktree)
    require(type(issue) is int and issue > 0, "retrospective_issue_invalid")
    directory = path(str(directory), directory=True)
    require(_within(root, directory), "retrospective_path_outside_root")
    try:
        report_raw = (directory / REPORT).read_bytes()
        facts_raw = (directory / FACTS).read_bytes()
    except FileNotFoundError as error:
        raise ValueError(f"retrospective_file_missing: {error.filename}") from None
    try:
        report = parse(report_raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        raise ValueError("retrospective_report_unparsable") from None
    require(isinstance(report, dict), "retrospective_report_not_object")
    require(report.get("schema_version") == SCHEMA_VERSION, "retrospective_report_schema_version")
    require(validator._is_iso_timestamp(str(report.get("generated_at") or "")),
            "retrospective_report_generated_at")
    stated = report.get("completeness")
    require(isinstance(stated, dict) and stated.get("verdict") in VERDICTS,
            "retrospective_report_completeness")
    # `89`, `#89` and `acme/repo#89` are the same issue; reusing the validator's rule keeps one
    # identity definition instead of letting the index disagree with the report it indexes.
    require(validator._same_issue(report.get("issue"), issue), "retrospective_report_issue_mismatch")
    provenance = report.get("facts")
    require(isinstance(provenance, dict), "retrospective_report_facts_missing")
    declared = str(provenance.get("sha256") or "")
    require(SHA256.fullmatch(declared) is not None, "retrospective_report_facts_sha_format")
    require(declared == digest(facts_raw), "retrospective_report_facts_sha_mismatch")
    findings = report.get("findings")
    require(isinstance(findings, list), "retrospective_report_findings_missing")
    seen = set()
    for finding in findings:
        require(isinstance(finding, dict), "retrospective_report_finding_not_object")
        identifier = finding.get("id")
        require(_text(identifier), "retrospective_report_finding_id")
        require(identifier not in seen, "retrospective_report_finding_id_duplicate")
        seen.add(identifier)
        require(finding.get("severity") in validator.SEVERITIES,
                "retrospective_report_finding_severity")
        proposal = finding.get("proposal")
        require(isinstance(proposal, dict) and _text(proposal.get("verification_metric")),
                "retrospective_report_metric_missing")
    entry = {"schema_version": SCHEMA_VERSION, "kind": KIND, "issue": issue,
             "worktree": worktree, "path": str(directory),
             "attempt": attempt if attempt is not None else _label(root, directory),
             "generated_at": report["generated_at"], "recorded_at": now(),
             "report": {"name": REPORT, "sha256": digest(report_raw), "bytes": len(report_raw)},
             "facts": {"name": FACTS, "sha256": digest(facts_raw), "bytes": len(facts_raw)},
             "completeness": stated["verdict"], "findings": _findings_summary(report)}
    _append(root, entry, index=INDEX)
    # Read-back: the line was already re-read under the append lock; this re-reads the *files* the
    # line points at, so "registered" and "still verifies" cannot be two different answers.
    state, reasons, _ = _verify(root, dict(entry, line=0))
    return dict(entry, ok=state == OK, state=ARCHIVED if state == OK else UNVERIFIED,
                reasons=reasons)


def declare_none(root, *, issue, worktree, reason):
    """Record "this issue has no retrospective report", with the reason, as a queryable value."""
    root = _root(root)
    worktree = stored_worktree(worktree)
    require(type(issue) is int and issue > 0, "retrospective_issue_invalid")
    require(isinstance(reason, str) and 0 < len(reason) <= 200
            and not re.search(r"[()\n]", reason), "retrospective_none_reason_invalid")
    entry = {"schema_version": SCHEMA_VERSION, "kind": DECLARED, "issue": issue,
             "worktree": worktree, "recorded_at": now(), "reason": reason}
    _append(root, entry, index=INDEX)
    return {"ok": True, "state": NONE, "reason": reason, "answer": f"none ({reason})"}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = parser.add_subparsers(dest="command", required=True)

    registered = sub.add_parser("record", help="append one index line for a report directory")
    registered.add_argument("--root", required=True, help="archive root (deployment input)")
    registered.add_argument("--issue", required=True, type=int)
    registered.add_argument("--worktree", required=True, help="<repoId>::<path>")
    registered.add_argument("--directory", required=True, help="directory holding report.json")
    registered.add_argument("--attempt", help="default: the directory path relative to --root")

    declared = sub.add_parser("none", help="declare that this issue has no retrospective report")
    declared.add_argument("--root", required=True)
    declared.add_argument("--issue", required=True, type=int)
    declared.add_argument("--worktree", required=True)
    declared.add_argument("--reason", required=True)

    listed = sub.add_parser("reports", help="list the reports registered for an issue or worktree")
    query = listed.add_mutually_exclusive_group(required=True)
    query.add_argument("--issue", type=int)
    query.add_argument("--worktree")
    listed.add_argument("--root", required=True)

    compared = sub.add_parser("metrics", help="list verification_metric values and their changes")
    compared.add_argument("--root", required=True)
    filters = compared.add_mutually_exclusive_group(required=True)
    filters.add_argument("--issue", type=int)
    filters.add_argument("--worktree")
    compared.add_argument("--metric", help="case-insensitive fragment of the metric text")

    args = parser.parse_args(argv)
    try:
        if args.command == "record":
            result = record(args.root, issue=args.issue, worktree=args.worktree,
                            directory=args.directory, attempt=args.attempt)
        elif args.command == "none":
            result = declare_none(args.root, issue=args.issue, worktree=args.worktree,
                                  reason=args.reason)
        elif args.command == "reports":
            result = reports(args.root, issue=args.issue, worktree=args.worktree)
        else:
            result = metrics(args.root, issue=args.issue, worktree=args.worktree,
                             metric=args.metric)
    except (ValueError, OSError) as error:
        print(canonical({"ok": False, "error": str(error)}).decode(), file=sys.stderr)
        return 2
    print(canonical(result).decode())
    return {ARCHIVED: 0, NONE: 0, UNVERIFIED: 3, UNKNOWN: 4}[result["state"]]


if __name__ == "__main__":
    raise SystemExit(main())
