"""Check a retrospective report against the facts it claims to describe.

Why this exists: the report is written by a model reading ``issue-facts.json``, and the failure mode is
not a broken link - it is a confident sentence with a number that never appeared in the facts, or a
finding whose "evidence" points at a line range that does not contain the event. A reviewer cannot
recount every claim, so the claims that can be checked mechanically are checked here, and the rest
are refused outright (a finding without a measured cost or a countable metric is not a finding). The
cost is not always time: a coverage defect emits no seconds because the rules it blinds emit nothing,
and an unauthorised action is rated by what it changed. Those two carry `measured_waste.kind` plus an
impact sentence instead of `turns`/`wall_seconds`, so the rule stays "a finding states its cost"
rather than "a finding states seconds".

Two kinds of check, deliberately separated:

* **Facts are copied, not remembered.** ``summary_metrics`` and ``token_usage_groups`` must equal the
  facts file field for field. A model that "summarises" 770,773 tokens as "about 800k" fails here.
* **Evidence must resolve.** Every pointer must name a session that exists in the facts with the same
  ``sha256``, and a line range inside that file. The pointer's own ``prefix_sha256`` is recomputed
  from the transcript when the file is readable.

What this does not do: judge. It cannot tell whether a root cause is right, only whether the sentence
is supported by the bytes it cites.

Contract: ``validate()`` returns a list of ``{"code", "detail"}`` and never raises; the CLI exits 0
(valid), 1 (invalid, one line per problem) or 2 (usage). Read-only: it writes nothing.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import re
import stat
import sys

SCHEMA_VERSION = 1

# A category belongs to exactly one dimension: `over_swarmed` filed under `system_defect` would
# read as a control-plane bug and be routed to the wrong owner.
CATEGORY_BY_DIMENSION = {
    "system_defect": ("code_defect", "protocol_friction", "agent_adapter_gap", "observability_gap"),
    "swarm_roi": ("over_swarmed", "under_swarmed", "brief_distortion"),
    "orientation_tax": ("blind_search", "redundant_read"),
    "thrashing": ("edit_thrashing", "abandoned_edits"),
    "verification": ("unnecessary_full_suite", "repeated_failure", "redundant_verification"),
    # Who was allowed to do this? A retrospective that ignores it misses the largest class of
    # "nothing was broken, the action was simply not authorised".
    "authority_provenance": ("unauthorized_action", "missing_authorization_record",
                             "handoff_provenance_gap"),
}
DIMENSIONS = tuple(CATEGORY_BY_DIMENSION)
CATEGORIES = tuple(category for group in CATEGORY_BY_DIMENSION.values() for category in group)
SEVERITIES = ("low", "medium", "high", "critical")
SWM_ACTIONS = ("map_patch", "skill_compile", "knowledge_delta", "guardrail_promote", "code_fix")

# A cost with no seconds: which dimension each kind of untimed waste belongs to. Filing a coverage
# defect under `authority_provenance` (or the reverse) sends it to the wrong owner, the same reason
# every category has exactly one dimension. `turns: 0` / `wall_seconds: 0` are not an escape hatch -
# they claim a measurement nobody made ("unknown is never 0").
WASTE_KIND_BY_DIMENSION = {"coverage": "system_defect", "authority": "authority_provenance"}
WASTE_KINDS = tuple(WASTE_KIND_BY_DIMENSION)

# The report's sections are a contract: a missing section is how "we did not look" becomes
# indistinguishable from "nothing was there".
REQUIRED_SECTIONS = ("## 1. Outcome", "## 2. Completeness", "## 3. Metrics", "## 4. Findings",
                     "## 5. Gaps", "## 6. Not applied")
NO_FINDINGS_MARKERS = ("no findings", "无 finding", "无发现")

# Fields a report may not carry: this module's whole point is that nothing is applied automatically.
FORBIDDEN_FIELDS = ("applied", "auto_applied", "auto_apply", "changes_made", "commits", "pull_requests")


ISO_TIMESTAMP = re.compile(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})")


def _issue_key(value):
    text = str(value or "").strip()
    if "#" in text:
        repository, number = text.rsplit("#", 1)
        return (repository.strip().lower() or None, number.strip())
    return (None, text)


def _same_issue(left, right):
    (left_repo, left_number), (right_repo, right_number) = _issue_key(left), _issue_key(right)
    if left_number != right_number:
        return False
    # Two different repositories may both have an #89; only compare repos when both name one.
    return not (left_repo and right_repo) or left_repo == right_repo


def _is_iso_timestamp(text):
    if not ISO_TIMESTAMP.fullmatch(text):
        return False
    try:
        from datetime import datetime
        datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError:
        return False
    return True


def _error(code, detail):
    return {"code": code, "detail": detail}


def _is_number(value):
    """Finite only: NaN and Infinity both pass `isinstance(x, float)` and `not x < 0`."""
    return (isinstance(value, (int, float)) and not isinstance(value, bool)
            and math.isfinite(value))


def _non_empty_text(value):
    return isinstance(value, str) and value.strip() != ""


def validate(facts, report, *, transcript_reader=None):
    """Return every problem in `report`, most structural first. `transcript_reader(path)` may return
    the file's lines; when None the prefix hash is not recomputed (the CLI passes one)."""
    errors = []
    errors += _check_envelope(report, facts)
    sessions = _sessions_by_pointer_key(facts)
    errors += _check_completeness(report, facts)
    errors += _check_metrics(report, facts)
    errors += _check_findings(report, sessions, transcript_reader)
    return errors


def _check_envelope(report, facts):
    errors = []
    if not isinstance(report, dict):
        return [_error("report_not_object", "report.json must be an object")]
    if report.get("schema_version") != SCHEMA_VERSION:
        errors.append(_error("schema_version", f"expected {SCHEMA_VERSION}, got {report.get('schema_version')!r}"))
    for field in ("issue", "generated_at"):
        if not _non_empty_text(report.get(field)):
            errors.append(_error("missing_field", field))
    if report.get("generated_at") and not _is_iso_timestamp(str(report["generated_at"])):
        # `+00:00` is as valid as `Z`; rejecting it turned correct reports into failures.
        errors.append(_error("generated_at_format", report.get("generated_at")))
    facts_issue = facts.get("issue") if isinstance(facts, dict) else None
    if facts_issue and not _same_issue(report.get("issue"), facts_issue):
        # `89`, `#89` and `acme/repo#89` name the same issue; the check is identity, not spelling.
        errors.append(_error("issue_mismatch", f"facts say {facts_issue!r}, report says {report.get('issue')!r}"))
    provenance = report.get("facts")
    if not isinstance(provenance, dict):
        # Without this block the report can be validated against any facts file at all.
        errors.append(_error("facts_missing", "report.facts {path, sha256} is required"))
    else:
        if not _non_empty_text(provenance.get("path")):
            errors.append(_error("facts_path", "report.facts.path is required"))
        if not re.fullmatch(r"[0-9a-f]{64}", str(provenance.get("sha256") or "")):
            errors.append(_error("facts_sha_format", "report.facts.sha256 must be 64 hex characters"))
    if report.get("not_applied") is not True:
        errors.append(_error("not_applied", "report must state not_applied: true"))
    for field in FORBIDDEN_FIELDS:
        if field in report:
            errors.append(_error("forbidden_field", field))
    if not isinstance(report.get("findings"), list):
        errors.append(_error("findings_not_list", "findings must be a list (possibly empty)"))
    return errors


def _check_completeness(report, facts):
    stated = report.get("completeness") if isinstance(report.get("completeness"), dict) else {}
    fact_block = facts.get("completeness") if isinstance(facts.get("completeness"), dict) else {}
    verdict = fact_block.get("verdict")
    if not verdict:
        return [_error("facts_incomplete", "facts have no completeness.verdict")]
    if verdict == "unavailable":
        return [_error("unavailable_verdict",
                       "facts are unavailable, so no report is written (SKILL.md §1)")]
    if stated.get("verdict") != verdict:
        return [_error("verdict_mismatch", f"facts say {verdict!r}, report says {stated.get('verdict')!r}")]
    fact_gaps = fact_block.get("gaps") or []
    stated_gaps = stated.get("gaps")
    if stated.get("verdict") != "complete":
        if not isinstance(stated_gaps, list):
            return [_error("gaps_missing", "a partial/unavailable verdict must list the gaps")]
        if stated_gaps != fact_gaps:
            # Equal length is not enough: two different gaps of the same size used to pass.
            return [_error("gaps_mismatch", "gaps must be copied from the facts unchanged")]
    return []


METRIC_KEYS = ("sessions_count", "total_turns", "canonical_tool_calls")


def _check_metrics(report, facts):
    errors = []
    facts_metrics = facts.get("summary_metrics") if isinstance(facts.get("summary_metrics"), dict) else {}
    stated = report.get("summary_metrics") if isinstance(report.get("summary_metrics"), dict) else {}
    if not stated:
        return [_error("metrics_missing", "summary_metrics must copy the facts")]
    for key in METRIC_KEYS:
        if key not in stated:
            errors.append(_error("metric_missing", key))
        elif stated[key] != facts_metrics.get(key):
            errors.append(_error("metric_mismatch", f"{key}: facts {facts_metrics.get(key)!r}, report {stated[key]!r}"))
    if "token_usage_groups" not in report:
        errors.append(_error("tokens_missing", "token_usage_groups must be copied from the facts"))
    elif report["token_usage_groups"] != facts.get("token_usage_groups"):
        errors.append(_error("tokens_mismatch", "token_usage_groups must equal the facts"))
    return errors


def _sessions_by_pointer_key(facts):
    index = {}
    for session in facts.get("sessions") or []:
        if not isinstance(session, dict):
            continue
        index[(session.get("agent"), session.get("session_id"), session.get("path"))] = session
    return index


def _check_findings(report, sessions, transcript_reader):
    errors = []
    findings = report.get("findings")
    if not isinstance(findings, list):
        return errors
    seen = set()
    for position, finding in enumerate(findings, 1):
        label = finding.get("id") if isinstance(finding, dict) else None
        where = f"finding {position}" + (f" ({label})" if label else "")
        if not isinstance(finding, dict):
            errors.append(_error("finding_not_object", where))
            continue
        # A finding without a title and a root cause is a symptom with a pointer; the readable form
        # states both, so the machine form has to carry them too.
        for field in ("title", "root_cause"):
            if not _non_empty_text(finding.get(field)):
                errors.append(_error("finding_text", f"{where}: {field} is required"))
        if not _non_empty_text(finding.get("id")):
            errors.append(_error("finding_id", where))
        elif finding["id"] in seen:
            errors.append(_error("finding_id_duplicate", f"{where}: id reused"))
        else:
            seen.add(finding["id"])
        if finding.get("dimension") not in DIMENSIONS:
            errors.append(_error("finding_dimension", f"{where}: {finding.get('dimension')!r}"))
        if finding.get("category") not in CATEGORIES:
            errors.append(_error("finding_category", f"{where}: {finding.get('category')!r}"))
        elif finding.get("dimension") in CATEGORY_BY_DIMENSION and \
                finding["category"] not in CATEGORY_BY_DIMENSION[finding["dimension"]]:
            errors.append(_error("finding_pair", f"{where}: {finding['category']!r} is not a "
                                                f"{finding['dimension']!r} category"))
        if finding.get("severity") not in SEVERITIES:
            errors.append(_error("finding_severity", f"{where}: {finding.get('severity')!r}"))
        errors += _check_waste(finding, where)
        errors += _check_proposal(finding, where)
        errors += _check_pointers(finding, where, sessions, transcript_reader)
    return errors


def _check_waste(finding, where):
    waste = finding.get("measured_waste")
    if not isinstance(waste, dict):
        return [_error("waste_missing", f"{where}: measured_waste is required")]
    if waste.get("kind") is not None:
        # Timed by default: only `coverage` / `authority` may state a cost without seconds.
        return _check_untimed_waste(finding, waste, where)
    errors = []
    for field in ("turns", "wall_seconds"):
        value = waste.get(field)
        if not _is_number(value) or value < 0:
            errors.append(_error("waste_value", f"{where}: measured_waste.{field} must be a non-negative number"))
    # Where the number came from: a rule that emits `measured_waste` is the facts; a rule that emits
    # only a pointer forces the analyst to time the slice, and that must be stated, not blended in.
    source = waste.get("source")
    if source is not None and source not in ("facts", "slice"):
        errors.append(_error("waste_source", f"{where}: measured_waste.source must be facts or slice"))
    if source == "slice" and not _non_empty_text(waste.get("basis")):
        errors.append(_error("waste_basis", f"{where}: a slice-derived waste needs a basis sentence"))
    return errors


def _check_untimed_waste(finding, waste, where):
    """`kind` + `impact` + `basis` instead of seconds.

    `impact` is the claim (which rule class went blind, what the unauthorised action changed);
    `basis` is how the severity in method.md §4 was fixed from it. Two sentences, because a single
    adjective is what `severity` already is, and the point of the branch is that the cost is
    arguable at all.
    """
    kind = waste.get("kind")
    if kind not in WASTE_KINDS:
        return [_error("waste_kind", f"{where}: measured_waste.kind must be one of {WASTE_KINDS}, "
                                      f"got {kind!r}")]
    errors = []
    expected = WASTE_KIND_BY_DIMENSION[kind]
    if finding.get("dimension") != expected:
        errors.append(_error("waste_kind_mismatch", f"{where}: a {kind} waste belongs to "
                                                    f"{expected!r}, not {finding.get('dimension')!r}"))
    for field in ("turns", "wall_seconds"):
        if waste.get(field) is not None:
            errors.append(_error("waste_mixed", f"{where}: a {kind} waste has no seconds; "
                                                  f"measured_waste.{field} must be omitted or null"))
    if waste.get("source") is not None:
        errors.append(_error("waste_source", f"{where}: a {kind} waste has no timed source"))
    if not _non_empty_text(waste.get("impact")):
        errors.append(_error("waste_impact", f"{where}: a {kind} waste needs an impact sentence "
                                              f"(which rule class went blind, or what the action changed)"))
    if not _non_empty_text(waste.get("basis")):
        errors.append(_error("waste_basis", f"{where}: a {kind} waste needs a basis sentence "
                                            f"fixing its severity (method.md §4)"))
    return errors


def _check_proposal(finding, where):
    proposal = finding.get("proposal")
    if not isinstance(proposal, dict):
        return [_error("proposal_missing", where)]
    errors = []
    for field in ("target_path", "change_summary", "verification_metric"):
        if not _non_empty_text(proposal.get(field)):
            errors.append(_error("proposal_field", f"{where}: proposal.{field} is required"))
    target = proposal.get("target_path")
    if _non_empty_text(target):
        if target.startswith("/") or ".." in target.split("/"):
            errors.append(_error("proposal_target", f"{where}: target_path must be repo-relative"))
    metric = proposal.get("verification_metric")
    if _non_empty_text(metric) and not re.search(r"\d", metric):
        errors.append(_error("proposal_metric_not_countable",
                             f"{where}: verification_metric needs a number to count"))
    if "swm_action" in proposal or "compression_check" in proposal:
        errors += _check_compression(proposal, where)
    return errors


def _check_compression(proposal, where):
    errors = []
    action = proposal.get("swm_action")
    if "swm_action" in proposal and action not in SWM_ACTIONS:
        errors.append(_error("proposal_swm_action", f"{where}: swm_action must be one of {SWM_ACTIONS}"))
    check = proposal.get("compression_check", {})
    if not isinstance(check, dict):
        return errors + [_error("proposal_compression_check", f"{where}: compression_check must be an object")]
    if check.keys() - {"replaces_paths", "why_not_lower_layer"}:
        errors.append(_error("proposal_compression_check", f"{where}: unknown compression_check fields"))

    target = proposal.get("target_path")
    summary = proposal.get("change_summary")
    # A deletion must be explicit so free-form prose about deleting a paragraph cannot exempt an edit.
    deletion = (isinstance(summary, str) and summary.startswith("delete:")
                and _non_empty_text(summary[len("delete:"):]))
    markdown_edit = isinstance(target, str) and target.strip().lower().endswith(".md") and not deletion
    if action == "knowledge_delta" or markdown_edit or "why_not_lower_layer" in check:
        if not _non_empty_text(check.get("why_not_lower_layer")):
            errors.append(_error("proposal_why_not_lower_layer",
                                 f"{where}: why_not_lower_layer must be an explanation"))

    paths = check.get("replaces_paths", [])
    if not isinstance(paths, list) or not all(_valid_replacement(path, len(paths)) for path in paths):
        errors.append(_error("proposal_replaces_paths", f"{where}: replaces_paths must list repo-relative "
                             'paths or be ["none:<reason>"]'))
    elif action in ("skill_compile", "guardrail_promote") and not paths:
        errors.append(_error("proposal_replaces_paths", f"{where}: {action} requires non-empty replaces_paths"))
    return errors


def _valid_replacement(path, count):
    if not _non_empty_text(path):
        return False
    if path.startswith("none:"):
        return count == 1 and _non_empty_text(path[len("none:"):])
    return (path == path.strip() and not path.startswith("/") and "\\" not in path and "\0" not in path
            and not re.match(r"^[A-Za-z]:", path) and ".." not in path.split("/") and path not in (".", "./"))


def _check_pointers(finding, where, sessions, transcript_reader):
    pointers = finding.get("evidence_pointers")
    if not isinstance(pointers, list) or not pointers:
        return [_error("evidence_missing", f"{where}: at least one evidence pointer is required")]
    errors = []
    for position, pointer in enumerate(pointers, 1):
        tag = f"{where} pointer {position}"
        if not isinstance(pointer, dict):
            errors.append(_error("pointer_not_object", tag))
            continue
        for field in ("agent", "session_id", "path", "sha256", "line_start", "line_end"):
            if pointer.get(field) in (None, ""):
                errors.append(_error("pointer_field", f"{tag}: {field} is required"))
        start, end = pointer.get("line_start"), pointer.get("line_end")
        if not all(isinstance(value, int) and not isinstance(value, bool) for value in (start, end)):
            errors.append(_error("pointer_lines", f"{tag}: line_start/line_end must be integers"))
            continue
        if start < 1 or end < start:
            errors.append(_error("pointer_lines", f"{tag}: invalid range {start}..{end}"))
        session = sessions.get((pointer.get("agent"), pointer.get("session_id"), pointer.get("path")))
        if session is None:
            errors.append(_error("pointer_unresolved", f"{tag}: not a session in the facts"))
            continue
        if pointer.get("sha256") != session.get("sha256"):
            errors.append(_error("pointer_sha", f"{tag}: sha256 does not match the facts"))
            continue
        prefix = pointer.get("prefix_sha256")
        if not re.fullmatch(r"[0-9a-f]{64}", str(prefix or "")):
            errors.append(_error("pointer_prefix_format", f"{tag}: prefix_sha256 must be 64 hex characters"))
            continue
        if transcript_reader is None:
            continue
        try:
            lines = transcript_reader(pointer["path"])
        except (OSError, ValueError) as error:
            # Contract: validate() never raises. An unreadable transcript is a finding about the
            # evidence, not a reason to lose the whole report.
            errors.append(_error("pointer_unreadable", f"{tag}: {error}"))
            continue
        if end > len(lines):
            errors.append(_error("pointer_range", f"{tag}: line_end {end} is beyond the file ({len(lines)} lines)"))
            continue
        if _prefix_sha256(lines, end) != prefix:
            errors.append(_error("pointer_prefix", f"{tag}: prefix_sha256 does not match the file"))
    return errors


def _prefix_sha256(lines, line_count):
    digest = hashlib.sha256()
    for index, line in enumerate(lines, 1):
        if index > line_count:
            break
        digest.update(line)
        digest.update(b"\n")
    return digest.hexdigest()


def validate_markdown(text, *, worktree=None, has_findings=None):
    errors = []
    if not _non_empty_text(text):
        return [_error("markdown_empty", "report.md is empty")]
    for section in REQUIRED_SECTIONS:
        if section not in text:
            errors.append(_error("markdown_section", section))
    if not re.search(r"read-only|只读", text, re.IGNORECASE):
        errors.append(_error("markdown_readonly", "report must state that it is read-only"))
    if worktree and worktree.rstrip("/") not in text:
        # The unfilled template carries every heading and the read-only line; naming the worktree it
        # actually looked at is what a placeholder cannot fake.
        errors.append(_error("markdown_worktree", "report must name the worktree from the facts"))
    body = _section_body(text, "## 4. Findings", "## 5.")
    if body is not None and has_findings is not None:
        lines = [line.strip().lower() for line in body.splitlines() if line.strip()]
        marked = any(marker in line for line in lines for marker in NO_FINDINGS_MARKERS)
        has_subsections = any(line.startswith("###") for line in lines)
        if has_findings and marked and not has_subsections:
            # A finding may legitimately quote "no findings"; only a section that contains nothing
            # but that sentence contradicts the report.
            errors.append(_error("markdown_findings_conflict",
                                 "findings exist but the Findings section says there are none"))
        if not has_findings and not marked:
            errors.append(_error("markdown_no_findings",
                                 "no findings given, so the report must say so explicitly"))
    return errors


def _section_body(text, start_heading, next_heading):
    start = text.find(start_heading)
    if start < 0:
        return None
    end = text.find(next_heading, start)
    return text[start:end if end >= 0 else len(text)]


def file_sha256(path):
    digest = hashlib.sha256()
    with open(path, "rb") as source:
        for block in iter(lambda: source.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def read_transcript(path):
    """Only regular files are read, and a symlink is refused rather than followed - the same
    O_NOFOLLOW rule the extractor uses, so a pointer cannot be redirected after the facts were made."""
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as source:
        if not stat.S_ISREG(os.fstat(source.fileno()).st_mode):
            raise OSError(f"not a regular file: {path}")
        data = source.read()
    lines = data.split(b"\n")
    if lines and lines[-1] == b"":
        # A JSONL file that ends with a newline has N lines, not N+1: keeping the trailing empty
        # element made the bound check one line too lenient.
        lines.pop()
    return lines


# --- CLI ---------------------------------------------------------------------------------
def main(argv=None):
    parser = argparse.ArgumentParser(description="Validate a retrospective report against its facts.")
    parser.add_argument("--facts", required=True, help="issue-facts.json")
    parser.add_argument("--report", required=True, help="report.json")
    parser.add_argument("--markdown", required=True, help="report.md (the report is a pair)")
    args = parser.parse_args(argv)

    try:
        with open(args.facts, "r", encoding="utf-8") as source:
            facts = json.load(source)
        with open(args.report, "r", encoding="utf-8") as source:
            report = json.load(source)
    except (OSError, ValueError) as error:
        print(f"error: {error}", file=sys.stderr)
        return 2
    if not isinstance(facts, dict) or not isinstance(report, dict):
        print("error: facts and report must both be JSON objects", file=sys.stderr)
        return 2

    errors = validate(facts, report, transcript_reader=read_transcript)
    provenance = report.get("facts") if isinstance(report.get("facts"), dict) else {}
    if provenance.get("sha256") and provenance["sha256"] != file_sha256(args.facts):
        errors.append(_error("facts_sha", "report.facts.sha256 does not match the facts file"))
    try:
        with open(args.markdown, "r", encoding="utf-8") as source:
            text = source.read()
    except OSError as error:
        errors.append(_error("markdown_unreadable", str(error)))
    else:
        findings = report.get("findings")
        errors += validate_markdown(text, worktree=facts.get("worktree"),
                                    has_findings=bool(findings) if isinstance(findings, list) else None)

    if errors:
        for item in errors:
            print(f"{item['code']}: {item['detail']}")
        print(f"{len(errors)} problem(s)")
        return 1
    print("report ok")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
