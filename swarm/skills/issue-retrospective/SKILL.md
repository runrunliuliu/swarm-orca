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
  directory this task is authorized to use, plus, once the validator accepts them, one appended line
  in `<archive root>/retrospective-index.jsonl` (§4.1). Two ways a directory is authorized, and
  nothing else is:
  - the delivery archive directory, resolved through `<archive root>/index.jsonl` by issue or
    worktree selector as [worktree-delivery](../worktree-delivery/SKILL.md) §5 defines, never guessed
    from a directory name. An `archived` result names the directory to write into; a declaration of
    `archived: none (<reason>)` means there is no archive directory — say so and stop rather than
    inventing one; a registered directory that no longer verifies is `unverified`, never `none`;
    `unknown` means no step declared an archive — report that and stop, never invent a directory;
  - the attempt directory named by a `needs-analysis` result from `retrospective_automation.py`
    (§1.1): the selector created it, or found it already holding exactly these facts
    (`attempt.reused: true`), and its receipt carries the directory and the digest of the
    `issue-facts.json` in it, so it is named by a tool, not by a caller. A directory that already
    holds a `report.json` or is named by a report row is never handed back this way. It is
    *not* a delivery registration — it never appears in `index.jsonl`, and that index's four states
    answer a different question (directory + manifest).
  Do not edit the worktree, do not stage, commit, push, open or merge a PR,
  do not create or close issues, do not run `orca worktree archive`.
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
| Facts | `issue-facts.json` from `python3 session_retrospective.py --worktree <wt> --issue <n> --base <pinnedSha> --out ...`, or an attempt directory the hourly selector wrote (§1.1) |
| Issue intent | the Issue body/title, and the `launch_mode` decision if the caller has it (`single` vs `swarm`) |
| Outcome | `git -C <wt> diff --stat <pinnedSha>..HEAD` (the facts name the worktree, not the sha) |

The Issue body, `<pinnedSha>` and the issue's `closedAt` come from the caller's brief; this skill has
no network access and no authority to infer them. Pass the sha as `--base` (that flag is what turns
`completeness.git_coverage` from `unverified` into a measured commit-vs-session check) and the
`closedAt` as `--issue-closed-at <ISO>` (the caller gets it with a read-only query such as
`gh issue view <n> --json closedAt`). If the brief does not carry one, write `unknown` in that field —
never guess a commit or an issue number.

If the facts verdict is `unavailable`, say so in your reply and **do not write a report**: there is
nothing to analyse, and `report.json` only accepts `complete` or `partial`.

### 1.1 When the caller was the hourly selector

An automation may hand you the directory that `retrospective_automation.py` (design §9.3, 甲段) just
wrote instead of naming the worktree by hand. Its JSON result says which case you are in, and the
answer is never yours to improve:

| selector outcome | what you do |
| --- | --- |
| `needs-analysis` | analyse the `attempt.directory` it names — that receipt is the write authorization (§0); `attempt.facts.sha256` is the digest of the `issue-facts.json` in it, and `attempt.partial` must be `false`. `attempt.reused: true` means this run found those exact facts already on disk, not that the directory is stale |
| `facts-only` | facts were written but analysis was not requested; do not analyse |
| `skipped-recorded` | every probed candidate already carries these exact facts; write nothing (`skipped` names them, `unprobed` names what the probe budget did not reach) |
| `unavailable` | one of four things, all of which mean write nothing: a probe failed (facts extraction threw, or the review's own session was found — `failed` names the issue and the probe cursor moved past it, so the next run looks at other candidates), a write failed after the attempt directory existed (`partial: true`), or the facts verdict itself is `unavailable` (an attempt directory exists as evidence but is not a candidate) |
| `no-candidate` | nothing qualified this hour; write nothing |

That selector does **not** decide findings, does not choose the model and does not create the
report: it only makes “which issue, and was it already done” mechanical. Its result also carries
`self_contamination` — if `checked` is false, no ops workspace was declared, so say the review
session itself was not excluded rather than assuming it was. `verified_absent` is a claim about
*paths only*: when it is `null`, or when `ancestry_unverified` is non-empty, the session's own
origin was not established and the report must not read that as “no self-pollution”.

## 2. Procedure

**Read [`method.md`](method.md) before analysing.** It is the part that says how: the five-step flow
(timeline → largest contributor → call/result/reasoning triple → was it mandated → severity), the nine
dimensions with what to read and when a signal is a false positive, the slice-reading rules, the impact
threshold, and a worked example.

This file only fixes the boundary around it:

1. Facts first, then the issue body. Do not recount what `issue-facts.json` already counted.
2. Open at most **five** slices, the largest contributors first; anything you did not open goes in
   `## 5. Gaps` instead of becoming a finding.
3. One finding per root cause. A symptom with no stated cause is not a finding. A candidate you
   opened and rejected goes into `## 5. Gaps` under "considered and rejected", not into the findings
   and not silently dropped.
4. `severity` follows `method.md` §4: `low` only when both `wall_seconds < 30` and `turns < 2`;
   coverage defects and unauthorised actions are rated by what they disable, not by seconds.
5. Fill the report and run the validator; fix what it rejects before handing the report over.

The ten dimensions live in `method.md` §2 (intent vs outcome, time structure, action mix, rework,
verification, failures and gates, context and cost, multi-agent collaboration, trace integrity,
authority and handoff provenance). Ten is the ceiling: a dimension with no evidence stays empty and is
not written up as a finding.

## 3. Finding rules

Every finding carries all four, or it is not a finding:

1. `dimension` + `category` from the closed sets in `issue_retrospective_report.py`
   (`DIMENSIONS` / `CATEGORIES`; a category belongs to exactly one dimension), plus `severity`, a
   one-line `title` naming the cause, and a `root_cause` sentence.
2. `evidence_pointers`: `{agent, session_id, path, sha256, line_start, line_end, prefix_sha256}` copied
   from the facts (for a pointer the facts did not emit, compute it the same way: sha256 over the
   first `line_end` lines). The validator rejects a pointer that does not resolve to a facts session.
3. `measured_waste`: `{turns, wall_seconds}` from the facts — or, for a coverage defect or an
   unauthorised action, `{kind: "coverage"|"authority", impact, basis}` with no seconds at all
   (`method.md` §4). A judgement without a measured cost is an opinion; leave it out. Never write
   `0` to stand in for a cost you could not measure.
4. `proposal`: `{target_path, change_summary, verification_metric}` where `target_path` is
   repo-relative and `verification_metric` contains a number to count ("bare `sync` calls in worker
   sessions: 0", "search calls before first edit: <= 3"). Include `swm_action` and
   `compression_check` in each proposal in both report formats.

### SWM classification and compression check

Choose one `swm_action` for the proposed change:

| Action | Proposed change |
| --- | --- |
| `map_patch` | Update a map or index that guides readers to the source of truth. |
| `skill_compile` | Move a deterministic skill step into a script. |
| `knowledge_delta` | Add, revise, or remove a knowledge entry. |
| `guardrail_promote` | Turn a written rule into an enforced check. |
| `code_fix` | Repair ordinary code behavior. |

Write `compression_check.why_not_lower_layer` for every `knowledge_delta` and every Markdown
target that will remain after the change. Explain why a map, script, or enforced check cannot
carry the change. For a whole-file deletion, start `change_summary` with `delete:` followed by
the deletion rationale. A `knowledge_delta` still requires the explanation when it deletes a file.

For `skill_compile` and `guardrail_promote`, list the old documentation paths to trim in the same
change in `compression_check.replaces_paths`. Use repo-relative paths, or a single
`["none:<reason>"]` entry when there is nothing to trim. Omit either member of `compression_check`
when it does not apply, and use `{}` when neither applies.

Root cause first, symptom second. If two findings share one cause, keep the cause and mention the
symptoms in its `change_summary`.

## 4. Output

Write both files into the destination §0 authorizes — either the delivery archive directory named
by the index lookup, or the attempt directory named by a `needs-analysis` receipt (§1.1). Never a
third name the caller happened to say. Sections are fixed; use `report-template.md` (same
directory) as the skeleton.

```bash
python3 <swarm>/issue_retrospective_report.py \
  --facts <archive>/issue-facts.json \
  --report <archive>/report.json \
  --markdown <archive>/report.md
# exit 0 = valid, 1 = problems printed one per line, 2 = usage/read error
```

Use this JSON shape for new reports. The v1 validator also accepts historical proposals that omit
both SWM fields. When either field is supplied, the validator checks its form and enforces the
applicable compression rules.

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
      "dimension": "system_defect|swarm_roi|orientation_tax|thrashing|verification|authority_provenance",
      "category": "<one of that dimension's categories>",
      "severity": "low|medium|high|critical",
      "root_cause": "<one sentence a fix can address>",
      "evidence_pointers": [
        {"agent": "trae", "session_id": "S", "path": "<from the facts>", "sha256": "<from the facts>",
         "line_start": 1, "line_end": 2, "prefix_sha256": "<sha256 over the first line_end lines>"}
      ],
      "measured_waste": {"turns": 1, "wall_seconds": 30},
      "proposal": {
        "target_path": "swarm/delivery_archive.py",
        "change_summary": "Check the archived file digest during read-back",
        "verification_metric": "accepted mismatched archive digests: 0",
        "swm_action": "guardrail_promote",
        "compression_check": {"replaces_paths": ["swarm/AGENTS.md"]}
      }
    }
  ],
  "not_applied": true
}
```

`measured_waste` is timed by default; `kind` is the only way to state a cost without seconds, and it
is limited to `coverage` (dimension `system_defect`) and `authority` (dimension
`authority_provenance`). With `kind`, `turns` / `wall_seconds` / `source` must be omitted or `null`
(a `0` there is a measurement nobody made), and both `impact` and `basis` are required:

```json
"measured_waste": {"kind": "coverage",
                   "impact": "all exit codes unavailable, so consecutive_tool_error cannot fire",
                   "basis": "method.md §4 coverage: the whole failure-class rule is blind -> medium"}
```

`completeness`, `summary_metrics` and `token_usage_groups` are copies; `facts.sha256` must equal the
digest of the facts file (the validator checks it); `--markdown` is required and must name the facts
worktree. `completeness.git_coverage` is copied too when it is present: `measured` plus a non-zero
`commits_outside_session_windows` is the gap that says the totals are a lower bound, and `unverified`
means the check did not run (re-run with `--base`, or say so in `## 5. Gaps`).
`summary_metrics.turn_semantics_by_agent` names the turn boundary each adapter counts; a turn count or
`max_turn_seconds` is only comparable inside one agent, never across two. `unavailable` facts mean no
report at all (see §1), so `findings` is a list that may be empty only when the markdown says so.

### 4.1 Register the report — the outbox

A validated report that nobody registered cannot be found again by issue, and its
`verification_metric` was never read by anything. One call appends one line per attempt to
`<archive root>/retrospective-index.jsonl` (append-only, one JSON line per report, never rewritten):

```bash
python3 <swarm>/retrospective_index.py record \
  --root <archive root> --issue <n> --worktree id:<repoId>::<worktreePath> \
  --directory <archive>/<name>
# --attempt defaults to the directory path relative to --root; a second attempt at the same issue
# appends a second line instead of overwriting the first
```

The line records the issue, the full `<repoId>::<path>` selector, both file digests
(`report.json`, `issue-facts.json`), `completeness.verdict`, the finding count, the severity
histogram, `generated_at`, `recorded_at` and the report directory. The digests and the summary are
read out of the files, never taken from what the caller says about them.

Two read-only queries answer what used to need a directory listing:

```bash
python3 <swarm>/retrospective_index.py reports --root <archive root> --issue <n>
python3 <swarm>/retrospective_index.py metrics --root <archive root> --issue <n> [--metric <text>]
```

`reports` reports the same four states as the archive lookup, and never a bare empty list:
`archived` (every row reads back at its digest), `unverified` (a row no longer reads back, or an index
line cannot be parsed — never `none`), `none` (an explicit `retrospective_index.py none --reason`
declaration) and `unknown` (nothing declared). A row states its own problem, so a report whose file
is gone reads as `unreadable` and one whose bytes changed reads as `mismatch`; both keep the row and
its recorded identity visible instead of dropping it. A corrupt index line is named by line number.

`metrics` lists the `verification_metric` text of every verified report, the numbers each text
contains, and each finding's `measured_waste`, then shows which fields differ between consecutive
reports of the same metric. It **lists and compares only**: it does not decide whether the metric was
met, does not score, rank or aggregate across issues, and does not say why a number moved. Only rows
that read back at their recorded digests contribute — a report that changed on disk contributes
nothing until someone explains why.

## 5. Done means

- Validator exits 0 on both files.
- `report.md` states the completeness verdict and every gap verbatim, including "ledger alignment not
  verified" when the task was `single`-mode and no Run ledger existed, and every
  `git_activity_outside_sessions` gap when one was emitted.
- `completeness.git_coverage.status` is `measured`, or the report says in `## 5. Gaps` why it is not
  (`unverified`/`unavailable`) and what was checked instead.
- Each finding's pointer was actually opened and matches the summary written next to it.
- The report is registered: `retrospective_index.py record` appended its line and
  `reports --issue <n>` answers `archived`, not `unknown` (or `none (<reason>)` is declared when no
  report was written at all).
- Nothing outside the archive directory and that one index line changed
  (`git -C <wt> status --porcelain` inside the worktree is empty; this skill never writes there).

## 6. Boundaries

- This skill does not start agents, does not mint grants, does not change gates and does not decide
  whether a change ships.
- It does not aggregate across issues: cross-issue trends are a different (unbuilt) capability.
- It never reports a public repository path, host name, account or session id in a file that will be
  committed; archive reports stay in the private archive unless someone desensitises them.
