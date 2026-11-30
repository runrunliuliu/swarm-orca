---
name: issue-retrospective
description: >-
  Turn one finished Issue's session transcripts into a read-only retrospective: read the deterministic
  facts produced by `session_retrospective.py`, open only the anomaly slices it points at, and report
  supported findings with evidence to a human. Use when asked to review how a finished task went, why
  it was slow or expensive, or whether a swarm split paid off. Never edits code, never files issues,
  never applies its own proposals.
---

# Issue retrospective

Read this skill in full. Paths are relative to this file (`swarm/skills/issue-retrospective/`).

The counts are already computed. `session_retrospective.py` read the raw JSONL and produced
`issue-facts.json`: turns, wall time, idle gaps, tool taxonomy, token groups, and line pointers into
the transcripts. **Your job is judgement on top of those bytes, not a second count.** If a number is
not in the facts, it does not go in the report.

## 0. Contract and permissions

- **Read-only.** The only files you write are the report pair (`report.md`, `report.json`) in the
  archive directory the caller named. Do not edit the worktree, do not stage, commit, push, open or
  merge a PR, do not create or close issues, do not run `orca worktree archive`.
- **No auto-apply.** A finding's `proposal` is a suggestion for a human reviewer to turn into its own
  task. Nothing in this skill changes a file, a prompt, `ORIENTATION.md` or a threshold.
- **Facts are copied, not paraphrased.** `summary_metrics` and `token_usage_groups` must be copied
  from `issue-facts.json` unchanged. "About 800k tokens" fails validation; 770,773 does not.
- **Unknowns stay unknown.** A `partial` verdict, a missing store or an `unverifiable` counter is
  reported as such. Never turn a gap into "no problem", and never write 0 where the facts wrote null.
- **Only pointers, not whole logs.** Read the line ranges `anomaly_pointers` names. Do not load a
  multi-megabyte transcript: the point of the split is that the reasoning happens on slices.

## 1. Inputs

Ask for (or find) exactly these, and stop if the first is missing:

| Input | Where |
| --- | --- |
| Facts | `issue-facts.json` from `python3 session_retrospective.py --worktree <wt> --issue <n> --out ...` |
| Issue intent | the Issue body/title, and the `launch_mode` decision if the caller has it (`single` vs `swarm`) |
| Outcome | `git -C <wt> diff --stat <pinnedSha>..HEAD` (the facts name the worktree, not the sha) |

The Issue body and `<pinnedSha>` come from the caller's brief; this skill has no network access and no
authority to infer them. If the brief does not carry one, write `unknown` in that field — never guess a
commit or an issue number.

If the facts verdict is `unavailable`, say so in your reply and **do not write a report**: there is
nothing to analyse, and `report.json` only accepts `complete` or `partial`.

## 2. Procedure

1. Read the facts end to end, then the issue body. Note `completeness.verdict`, `gaps`,
   `summary_metrics`, `token_usage_groups` and the pointer list.
2. For each pointer, read **only** `line_start..line_end` of its `path` (plus a few lines of context
   when the record is a single JSON line). Confirm the cited bytes say what the pointer summary says.
3. Run the five diagnoses below, but only where a pointer or a metric gives you something to stand on.
4. Write findings. One finding per root cause, not per symptom.
5. Fill the report and run the validator; fix what it rejects before handing the report over.

### 2.1 The five diagnoses

| Dimension | Look at | Allowed categories (closed set) |
| --- | --- | --- |
| `system_defect` | `consecutive_tool_error`, protocol gate bounces, adapter gaps | `code_defect`, `protocol_friction`, `agent_adapter_gap`, `observability_gap` |
| `swarm_roi` | decided mode vs actual diff size, handoff idle gap, subagent count | `over_swarmed`, `under_swarmed`, `brief_distortion` |
| `orientation_tax` | `calls_before_first_edit`, search/read share, repeated reads | `blind_search`, `redundant_read` |
| `thrashing` | edit → failing test → edit cycles, abandoned edits | `edit_thrashing`, `abandoned_edits` |
| `verification` | test calls, targeted vs full suite, repeated failures | `unnecessary_full_suite`, `repeated_failure` |

Do not invent a sixth dimension, and do not file a finding for a dimension you had no evidence for:
an empty dimension is a fact about the task, not a failure of the review.

## 3. Finding rules

Every finding carries all four, or it is not a finding:

1. `dimension` + `category` from the closed sets in `issue_retrospective_report.py`
   (`DIMENSIONS` / `CATEGORIES`; a category belongs to exactly one dimension), plus `severity`, a
   one-line `title` naming the cause, and a `root_cause` sentence.
2. `evidence_pointers`: `{agent, session_id, path, sha256, line_start, line_end, prefix_sha256}` copied
   from the facts (for a pointer the facts did not emit, compute it the same way: sha256 over the
   first `line_end` lines). The validator rejects a pointer that does not resolve to a facts session.
3. `measured_waste`: `{turns, wall_seconds}` from the facts. A judgement without a measured cost is an
   opinion; leave it out.
4. `proposal`: `{target_path, change_summary, verification_metric}` where `target_path` is
   repo-relative and `verification_metric` contains a number to count ("bare `sync` calls in worker
   sessions: 0", "search calls before first edit: <= 3").

Root cause first, symptom second. If two findings share one cause, keep the cause and mention the
symptoms in its `change_summary`.

## 4. Output

Write both files into the archive directory the caller named (`report.md` + `report.json`). Sections
are fixed; use `report-template.md` (same directory) as the skeleton.

```bash
python3 <swarm>/issue_retrospective_report.py \
  --facts <archive>/issue-facts.json \
  --report <archive>/report.json \
  --markdown <archive>/report.md
# exit 0 = valid, 1 = problems printed one per line, 2 = usage/read error
```

The JSON has a fixed shape. Every key below is required; omitting one is an error, not a default:

```json
{
  "schema_version": 1,
  "issue": "<copy facts.issue>",
  "generated_at": "2026-11-30T06:00:00Z",
  "facts": {"path": "issue-facts.json", "sha256": "<sha256 of that file>"},
  "completeness": {"verdict": "complete|partial", "gaps": []},
  "summary_metrics": {"sessions_count": 1, "total_turns": 1, "canonical_tool_calls": {}},
  "token_usage_groups": [],
  "findings": [
    {
      "id": "F-01",
      "title": "<one line: the cause>",
      "dimension": "system_defect|swarm_roi|orientation_tax|thrashing|verification",
      "category": "<one of that dimension's categories>",
      "severity": "low|medium|high|critical",
      "root_cause": "<one sentence a fix can address>",
      "evidence_pointers": [
        {"agent": "trae", "session_id": "S", "path": "<from the facts>", "sha256": "<from the facts>",
         "line_start": 1, "line_end": 2, "prefix_sha256": "<sha256 over the first line_end lines>"}
      ],
      "measured_waste": {"turns": 1, "wall_seconds": 30},
      "proposal": {"target_path": "swarm/AGENTS.md", "change_summary": "<what to change>",
                   "verification_metric": "<a number to count, e.g. bare sync calls: 0>"}
    }
  ],
  "not_applied": true
}
```

`completeness`, `summary_metrics` and `token_usage_groups` are copies; `facts.sha256` must equal the
digest of the facts file (the validator checks it); `--markdown` is required and must name the facts
worktree. `unavailable` facts mean no report at all (see §1), so `findings` is a list that may be
empty only when the markdown says so.

## 5. Done means

- Validator exits 0 on both files.
- `report.md` states the completeness verdict and every gap verbatim, including "ledger alignment not
  verified" when the task was `single`-mode and no Run ledger existed.
- Each finding's pointer was actually opened and matches the summary written next to it.
- Nothing outside the archive directory changed (`git -C <wt> status --porcelain` inside the worktree
  is empty; this skill never writes there).

## 6. Boundaries

- This skill does not start agents, does not mint grants, does not change gates and does not decide
  whether a change ships.
- It does not aggregate across issues: cross-issue trends are a different (unbuilt) capability.
- It never reports a public repository path, host name, account or session id in a file that will be
  committed; archive reports stay in the private archive unless someone desensitises them.
