# Retrospective — `acme/repo#123`

> Copy this file to the archive directory as `report.md`, fill every section, and never delete a
> heading: a missing section reads as "not looked at". `issue_retrospective_report.py --markdown`
> requires the six second-level headings (1–6), the facts worktree named below, and the Findings
> section to agree with `report.json`; `### 5.1 Considered and rejected` is expected but not
> machine-checked.

## 1. Outcome

- Issue: `acme/repo#123` — <title>
- Worktree: <copy `worktree` from issue-facts.json verbatim>
- Decided mode: `single` | `swarm` (source: <launch_mode / brief; unknown stays unknown>)
- Delivered: <commit range / PR, or "not delivered">
- Net diff: <files, added, deleted — or `unknown`>

## 2. Completeness

- Facts verdict: `complete` | `partial` (copied from the facts — do not soften). `unavailable` means
  no report is written; say so in the reply instead of filling this file.
- Gaps: <copy every `completeness.gaps` entry; write `none` only when the list is empty>
- Commit coverage: <copy `completeness.git_coverage`: `status`, `commits`, `commits_outside_session_windows`,
  `last_git_activity_at`; `unverified`/`unavailable` means the commit-vs-session check did not run — say
  so in `## 5. Gaps` and do not call the window fully covered>
- Edit-diff coverage: <copy `completeness.abandoned_file_edits`: `status`, `diff_paths` count,
  `edit_calls_with_targets`, `edit_calls_unresolved`; non-`measured` means the abandoned-edits check
  did not run — say so in `## 5. Gaps`, an empty pointer section is not "no abandoned edits">
- Unidentifiable rules: <copy `completeness.unidentifiable_rules` (`rule`, `reason`); a listed rule
  can never fire — say "unidentifiable", never "no problem found">
- Issue closed: <copy facts `issue_closed_at`, or `unknown`>
- Ledger alignment: `verified` | `not verified (single mode: no Run ledger)` | `not verified — <why>`
- Excluded sessions: <count and reason, or `none`>
- This report is read-only: nothing was applied, edited, filed or merged.

## 3. Metrics

Copy `summary_metrics` and `token_usage_groups` from `issue-facts.json` unchanged, then add one line of
interpretation per number you actually use in a finding.

- Sessions / turns / wall: <copied>
- Canonical tool calls: <copied>
- Calls before first edit: <copied>
- Tokens by (agent, contract, semantics): <copied, keep `null` where the facts had `null`>
- Turn semantics: <copy `summary_metrics.turn_semantics_by_agent`; state that turn counts and
  `max_turn_seconds` are compared only within one agent, never across agents>
- Test scope: <copy `summary_metrics.test_scope` (`full` / `targeted` / `unknown` and the two wall
  sums); keep `null` where no call of that scope stated its duration>
- Symbol index: <copy `completeness.orientation_index` (`path`, `status`, `symbols`); when `status`
  is not `ok`, `blind_symbol_search` could not fire at all - say that, do not write "no blind search">

## 4. Findings

Repeat this block per finding. Keep `report.json` as the machine form; this section is the readable form.

### F-01 — <one line: the root cause, not the symptom>

- dimension / category / severity: `<dimension>` / `<category>` / `<severity>`
- What happened: <2–4 sentences, each traceable to a pointer below>
- Evidence: `<agent> <session path>:<line_start>-<line_end>` (`sha256 <prefix>`)
- Measured waste: <turns>, <wall_seconds> s (<`source: facts` copied from the pointer, or `source:
  slice` plus the basis sentence when you timed it yourself>) — or, for a coverage defect / an
  unauthorised action, `kind: "coverage"|"authority"`, `impact: <which rule class went blind, or what
  the action changed>`, `basis: <the method.md §4 clause that fixed the severity>`, and no seconds
  (never `0`).
- Root cause: <why it happened, at the level a fix can address>
- Proposal for `<target_path>` — <change_summary>
- Verification metric: <countable metric>
- `swm_action`: `<map_patch|skill_compile|knowledge_delta|guardrail_promote|code_fix>`
- `compression_check`: <copy the object from report.json, including any `replaces_paths` and
  `why_not_lower_layer` required by the [SWM rules](SKILL.md#swm-classification-and-compression-check)>

If the facts support no finding, write exactly `No findings — <one sentence saying what was checked>`
here and keep the heading.

## 5. Gaps

- <pointer or metric that could not be produced, and what would be needed>
- Unimplemented rules that matter for this task: <e.g. `unnecessary_full_suite` is not computed; the
  test-cost part of this report is therefore unverified>
- Blind rules: <copy `completeness.blind_rules`, e.g. a session whose tool results state no exit
  code, so `consecutive_tool_error` and `repeated_failing_test` cannot fire — write `none` only when
  the list is empty>

### 5.1 Considered and rejected

- <candidate signal you opened and decided not to file, with the reason; write `none` if there was
  none. A rejected candidate is not a finding, but leaving it out entirely hides work you did.>

## 6. Not applied

- Nothing was applied. Every proposal above is a suggestion for a human to turn into its own task.
- Not done here: no code edit, no prompt change, no `ORIENTATION.md` change, no issue/PR created.
