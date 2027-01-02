# Council v1 host guide

Applies to `council-v1`: a supervised, read-only multi-expert discussion carried inside an
already-authorized strict TUI Run. The Coordinator hosts; experts are ordinary Workers on
native Task/Dispatch/Mailbox. This file grants no operations, budget, concurrency or write
access. `council-v1` is an admitted `domain_binding.adapter` on the supervised entry path —
the one read-only discussion exception that still runs inside a Run
([entry-paths](../../../docs/entry-paths.md)); admission still requires the full contract,
pinned materials and a consistent checker receipt described below.

Three documents divide the authority:

- [council-schema.md](../../../docs/design/council-schema.md) is the normative wire contract.
  Every field name below is copied from it; where this guide and the schema disagree, the
  schema wins and the guide is wrong.
- [discussion.md](discussion.md) owns the general protocol: eligibility, independence facts,
  exchange accounting, the single decision owner, the fixed-shape record, reopening and the
  four terminals. This file does not restate it; it adds only the council stage flow, the
  per-stage expert templates and the council-specific stop rules.
- [coordinator-loop.md](coordinator-loop.md) owns checkpoint semantics (`continue` / `wait` /
  `blocked` / `complete`), the no-progress fuse and the Operator `apply-review-clear` path.
  Council stages project onto its five-field checkpoint; they do not replace it.

This file is pinned as `materials.council_host` in `domain_binding`. Any edit changes the pin
and therefore the startup identity; treat a byte change as a contract change.

## 1. Fixed inputs before the first exchange

The contract fixes, before any draft is solicited: `decision_id` (stable across Runs and
reopens), `topic` (question, `default_plan`, `known_evidence`, `hypotheses`,
`hard_constraints`, `out_of_scope`), `baseline` (the minimal-plan record every revision is
compared against), `evidence_root` (the only writable root; the business repository stays
read-only), `acceptance` (stage-tagged requirements), `criteria`, `decider`
(`{actor, authority_ref}`, fixed before round one), `deliverable` (`choice` | `record`),
`experts` (each with the four independence facts of discussion.md §4), `repository`,
`scope`, and `policy` (`spec`, `max_workers`, both token budgets, `cost_budget`,
`deadline`, `max_active_redivergences`).

Two consequences the host enforces mechanically:

- `deliverable: choice` means a verified selection is owed; `deliverable: record` means the
  review record itself is the deliverable and `insufficient-evidence` can still deliver it.
  Never let a `choice` run report `complete` on an unmet requirement.
- Every record, snapshot, proposal, review and receipt lands under `evidence_root`. A path
  outside the `observation.roots ∩ read_roots ∖ exclude_paths` intersection is refused before
  publication; the host does not create directories implicitly.

## 2. Per-round record

Every dispatch-and-settlement round produces one immutable snapshot
(`schema_version: 1`, `snapshot_id`, `seq`, `prev`, `stage`, `participants`,
`delivery_mode`, `records`, `next_action`). Before settling a round the host records:

| Field | Content |
| --- | --- |
| `records.open_points` | refs to the open-point records still alive after this round; an answered point is closed with its resolving evidence, not deleted |
| `next_action.reason` / `expected_change` | what the next round may change and how that change is verified; "nothing" is a valid answer and ends the point |
| `next_action.participants` | the experts dispatched next; only listed experts are dispatched — unrelated experts are not re-sent work |
| `participants[].visible_inputs` | every material ref actually sent to that participant; blind-stage inputs must not contain other drafts |
| `participants[].context_exposed` | the exposure fact for that participant this round (rules in §3.1) |
| `usage` headroom | remaining `expert_net_token_budget` and `system_total_token_budget` against both cumulative counters; a missing reading is recorded `unknown`, never zero, and never claimed as a hard limit |
| `baseline` comparison | each revised proposal states `changes.{scope,benefits,costs,evidence}` and is compared with `baseline` so consecutive special cases cannot cancel out the gain |

Budget check happens before every dispatch: if remaining budget cannot satisfy the admission
condition, switch to single-expert analysis rather than over-dispatching to fill seats.

## 3. Stage flow

The acceptance stages are `blind_drafts`, `aggregation`, `cross_examination`,
`dual_review`, `final_ballot`, `decision_record`. They are checkpoints on one continuous
discussion, not ten task types; no stage convenes the full panel by default, and no stage
runs merely to fill a round count.

### 3.1 `blind_drafts` — independent first drafts

- **Visible inputs**: each expert receives only its own brief — role `intent`, the question,
  `criteria`, its own constraints. No other draft, no shared directory listing, no author
  names on anything it can see.
- **Delivery**: `delivery_mode: mailbox_only` (default) — the draft is a directed reply to
  the host on the native mailbox; nothing is staged in a shared directory. `isolated_file`
  is allowed only under `evidence_root` with a per-decision/round/expert private directory:
  resolve the real path, verify read permission, only the author and host may read, and
  reject out-of-bounds paths, symlink escapes and shared-readable copies. If isolation
  cannot be proven, use `mailbox_only`. Any draft already mutually readable is recorded
  `shared_unisolated` and its author is `context_exposed: true` for independence purposes.
- **Output**: one draft payload per expert
  `{schema_version: 1, expert, idea_id, text}` — the host-level record shape the domain
  checker validates; the wire contract itself pins only `records.blind_drafts: [ref]`, and
  `source_ideas` later cites `{idea_id, author, snapshot_ref}`. The host assigns the idea
  number; the minimal baseline plan is retained as the control candidate. A blind-stage
  snapshot must have
  `delivery_mode` of `mailbox_only` or `isolated_file` — `shared_unisolated` there is
  rejected.
- **`context_exposed` consequences** (discussion.md §4, council-schema "交付模式与上下文暴露"):
  same-expert Q&A inside one unclosed Dispatch may continue its own context; a new Dispatch
  naming a `terminal` — even the same expert's — records `context_exposed: true` and may
  only do non-independent work; cross-author takeover, inheriting another author's session
  or private draft, or restoring an old author's session on a fresh terminal all record
  `context_exposed: true` and cannot be washed clean. An exposed participant does not count
  as an independent blind drafter and cannot be an independent reviewer.
- **Responsible**: each expert drafts; the host collects, verifies counts and exposure
  facts, and only then publishes the public snapshot.

### 3.2 Creative protection

New ideas get at least one strengthening pass before any ranking or elimination: other
experts first help complete them and write objections as design constraints. `hard_constraints`
stay in force throughout. Protection is a stage property of the round record, not a separate
record type — the host marks the round's `next_action.expected_change` accordingly.

### 3.3 `aggregation` — multi-source synthesis

- **Visible inputs**: the published blind-draft snapshot (author names may be hidden), the
  open points, and the baseline.
- **Output**: proposal records — merge duplicates, separate facts from assumptions and
  preferences, keep 2–4 representative candidates, and record where minority views went.
  Exact record shape:

  ```text
  {schema_version: 1, proposal_id, version, parent,
   snapshot, source_ideas: [{idea_id, author, snapshot_ref}],
   revision_authors: [expert], claims: [ref], counterexamples: [ref],
   changes: {scope, benefits, costs, evidence: [ref]}, reviews: [review]}
  ```

- **`source_ideas` vs `revision_authors`**: `source_ideas` traces every contributing idea
  to its origin; `revision_authors` lists only who wrote this version (1–2 for Standard). A
  4-expert panel can synthesize one version from ≥3 sources while `revision_authors` stays
  small enough to leave room for two independent reviewers. Conflating the two is a
  contract violation, not a style choice.
- **Responsible**: assigned synthesis authors draft; the host publishes the public snapshot
  (`records.public_snapshot`) that reviewers will see. Publication is authorized visibility
  and does not itself trigger `context_exposed`.

### 3.4 `cross_examination` — targeted challenge

- **Visible inputs**: the current public snapshot, the assigned open point, the challenger's
  own prior positions. Not other reviewers' pending conclusions.
- **Output**: counterexample records — restate the opponent's strongest argument first, then
  give a counterexample that could change the choice, with trigger condition, consequence
  and verification method. Updates `records.open_points`; unresolved points stay open with
  refs, not prose.
- **Responsible**: the original questioner plus affected authors; the host bounds scope to
  the open point.

### 3.5 Partial revision — new version, not new proposal

- **Visible inputs**: the snapshot plus the specific open points assigned.
- **Output**: `version + 1` with `parent` pointing at the previous version ref; record what
  the revision solves, which rules/costs/risks it adds. No substantive change → no new
  version. Every material change invalidates prior reviews for the new version: old
  signoffs remain history and are never reused as new-version signoff.
- **`revision_authors`** stays 1–2; new contributors join through `source_ideas`, not by
  inflating the author list.

### 3.6 `dual_review` — two independent same-version reviews

- **Visible inputs**: the exact public snapshot (`snapshot_sha256` of the published bytes)
  for the version under review, plus each reviewer's own assigned question.
- **Eligibility**: each reviewer must satisfy all of — `∉ revision_authors`,
  `context_exposed == false`, a terminal and session fresh relative to that snapshot (not
  used earlier in the discussion), and the two reviewers must not share a terminal or
  session with each other. Author self-review is never a substitute; an ineligible or
  unverifiable reviewer leaves the item pending-verification.
- **Output**: review records `{reviewer, proposal_id, version, snapshot_sha256, verdict,
  findings, reviewed_at}`. Two `approved` reviews on the same version and snapshot produce
  a `signoff_validity` row with `valid_for_current: true`; anything else derives
  `superseded-by-version`, `redivergence-<id>-invalidated` or
  `insufficient-independent-reviews` — the host reports the derived reason, never asserts
  validity itself.

### 3.7 `final_ballot` — independent final recommendations

- **Visible inputs**: one identical candidate snapshot for everyone — candidates,
  counterexamples, evidence and the baseline.
- **Output**: each expert independently submits a recommendation, the grounds for changing
  it, reserved objections and reopen conditions. A substantive new proposal or decisive new
  fact appearing only in the final turn is marked unverified and carried forward; it does
  not retroactively enter the ballot.

### 3.8 `decision_record` — convergence

The `decider` (fixed before round one, holding `authority_ref`) compares surviving
candidates against `baseline` under the fixed `criteria`, item by item — never by vote
count or self-reported confidence. The decision record keeps the discussion.md §7 eight
fields in order (§6 below shows the shape) and names the adopted `proposal_id`/`version`
(or the baseline) only when that version's signoff is `valid_for_current`; a non-`decided`
terminal carries no selection. `grants_authority` is always `false`: the conclusion
authorizes no business-repo write, merge, deploy or execution.

## 4. Expert task templates

Every expert dispatch uses this skeleton; per-stage deltas follow. Values are instantiated
per dispatch, never copied from another Run.

```text
role: <intent from contract.experts[]>          # e.g. architecture / UX / reliability /
                                               # minimalism / cost / unconvention
visible_inputs: <exact ref list for this stage> # never "see the shared dir"
delivery_mode: <mailbox_only | isolated_file>   # + the isolation proof expected
drafts_visible_to_others: <no|yes, with snapshot ref>
context_exposed_expectation: <bool>            # declared, verified against §3.1 rules
output_schema: <draft record | counterexample | review | ballot | decision input>
budget_slice: <remaining headroom it may consume>
```

| Stage | Template deltas |
| --- | --- |
| `blind_drafts` | `drafts_visible_to_others: no`; `delivery_mode` per §3.1; output is the illustrative draft payload `{schema_version, expert, idea_id, text}` (§3.1) |
| creative protection | inputs add the public snapshot; output is a strengthening note or a constraint-form objection, not a ranking |
| `aggregation` | only the named `revision_authors`; output is a proposal record with `source_ideas` + `revision_authors` |
| `cross_examination` | inputs add assigned open point; output is counterexample records with trigger/consequence/verification |
| partial revision | inputs add parent version ref + assigned points; output is `version+1` proposal or an explicit no-change note |
| `dual_review` | inputs are the pinned snapshot only; output is the review record; eligibility preconditions restated in the brief |
| `final_ballot` | inputs are the single candidate snapshot; output is recommendation + change-grounds + objections + reopen conditions |

A planning receipt (`effectsApplied: false`) never proves a Worker started or answered
independently; `participants[]` records the actual Task/Dispatch/terminal/session facts.

## 5. Loop control: milestones, fuse, redivergence, stop

### 5.1 Milestones feed the existing fuse

Map the six acceptance stages onto the checkpoint projection's `requirements` rows
(`status`, `evidence`, `path_review_ref`). A stage counts as reached only when its bound
evidence records exist — a snapshot, proposal version, review pair, ballot or decision
record — never on a command exit code or a model's say-so. Milestones must be genuinely met
before the fuse limit or escalated to the Operator early; forging `met` or resetting history
is a contract violation the checker rejects.

Settled-action counting follows coordinator-loop.md: one host action dispatching several
experts settles as one step when it completes with results and evidence; replies,
redeliveries, ACKs and dependency polls count zero; several replies settling one action
count one. The no-progress counter clears only when an original requirement ID first becomes
`met`; new evidence, renames and repeated claims do not clear it.

### 5.2 The three-step fuse and `apply-review-clear`

At the third consecutive settled action (`continue` or bounded `dependency_wait`) with no
new `met`, the scheduler persists `review_required` /
`tui_scheduler_no_acceptance_progress` before the next automatic dispatch (public `limit=3`).
The Operator may then submit an immutable `scheduler-review-clear` via `apply-review-clear`,
matching the config, the full stop, the stopped checkpoint and a `domain_check` whose receipt
is `continue`. The clearance does **not** reset the counter: a fourth step with no new `met`
counts as 4, stops again, and the old clearance is void. A run already stopped while waiting
stays stopped — dependency completion or a rewritten head does not unlock it, and a
`wait`/`continue` receipt there reports
`tui_scheduler_review_clear_binding_mismatch`. Preserve the stop record and outbox; the
Operator reconciles unresolved work and decides stop or separately authorized reopen,
accumulated budget intact.

### 5.3 Active redivergence

Redivergence (returning to the creative-protection stage for a genuinely better direction)
consumes `max_active_redivergences` — Quick 0, Standard ≤1, Deep 2–3. First synthesis and
revision on an existing open point do not consume it. Each event records `id`, `seq`,
`consumed`, `scope` (affected proposal ids), `proposer`, a `falsifiable_check` (which ranking
or metric the new direction could reverse, and the test that would falsify it) and
`invalidated_signoffs`. A redivergence that overturns an assumption a proposal depended on
invalidates that proposal's affected-version signoffs at once — historical milestones stay
`met`, but `signoff_validity` flips and affected versions need fresh independent review.
Reopening the question under changed goal or scope pauses and goes back to the `decider`;
within unchanged goal and authorization the host may re-examine assumptions, accumulating
the same budget.

### 5.4 No-increment stop and the four terminals

End a point when one round trip produces no conclusion-relevant increment; end the
discussion when no point can advance. Remaining value trade-offs go to the `decider`;
missing decisive facts produce the minimal experiment, its decision criterion and its owner
— if running it needs separate authorization, stop at pending-verification. At `deadline`
or exhausted budget: stop dispatching, list unreviewed versions and open points, never force
a winner — `terminal: stopped-budget`. The four terminals and their owners/reopen rules are
discussion.md §7's; the projection shapes the checker enforces are: `decided` → all
requirements `met` → `complete`; `insufficient-evidence` → a real `waiting` path + barrier +
`wait` `next_action` (unless `deliverable: record` with everything met); `escalate-value-choice`
and `stopped-budget` → `blocked` + `path_review_ref`, `decision: blocked`,
`next_action: null`. Reopen appends the reason to the original record on the same
`decision_id`; consumption never resets.

## 6. Record examples: the four insufficiency cases

Each example shows the discussion.md §7 eight-field record in order, with council-schema
field names. `<ref:...>` / `<pin:...>` are binding-time placeholders resolved inside
`evidence_root`; these are contract shapes, not executed facts.

### 6.1 Qualification insufficient — cannot staff independent review

Detected when the expert pool cannot supply two reviewers that are simultaneously
`∉ revision_authors`, `context_exposed == false` and session-fresh (for example three experts
where two co-authored, or every candidate reviewer reused a terminal). The honest record
does not pretend: `dual_review` stays unmet, `signoff_validity` would derive
`insufficient-independent-reviews`, and no author self-review is substituted.

```text
1. decision and baseline:   decision_id "notify-...-001"; baseline = per-event notify record
2. options and evidence:    proposal refs AB1@v1, AB2@v2 (signoff_validity: false,
                            reason insufficient-independent-reviews)
3. open points:             <ref:open/dual-review-unstaffable>
4. conclusion and reasons:  no selection; independence requirement cannot be met in scope
5. end state:               escalate-value-choice — the gap is an authorization/scope
                            boundary, handed to the owner holding decision authority
6. next-step owner:         decider actor + authority_ref; non-participants advise only;
                            authorization tag: confirmed outside that authorization,
                            needs separate authorization (new experts/terminals/scope)
7. invalidation/reopen:     owner expands scope (fresh terminals/sessions or more experts)
                            under new authorization, or accepts reduced assurance explicitly
8. archival state:          decision_record ref; grants_authority false; usage.unknown lists
                            any unmeasured expert_net_tokens tails
```

Projection: `dual_review`/`final_ballot` `blocked` + `path_review_ref`,
`decision_record` per owner state; control chain `decision: blocked`. Had the run never
started, the same eight fields are delivered in the reply and marked `pending archival`.

### 6.2 Insufficient evidence — options not distinguishable

Replay data absent; AB2 and the baseline cannot be separated on escalation-miss count.

```text
1. decision and baseline:   decision_id; baseline ref
2. options and evidence:    AB2@v2 refs + evidence refs showing the missing replay dataset
3. open points:             <ref:open/severity-escalation-replay>
4. conclusion and reasons:  neither side's evidence distinguishes the options
5. end state:               insufficient-evidence
6. next-step owner:         original responsible party; minimal replay experiment +
                            decision criterion recorded; authorization tag: confirmed
                            outside that authorization, needs separate authorization
7. invalidation/reopen:     new evidence separates the options
8. archival state:          decision_record ref with no selection; deliverable: record can
                            still deliver the record itself
```

Projection: `final_ballot` `waiting` + path/barrier `b-replay` + `wait`-kind
`next_action` (owner `coordinator`, deliverables + validation named). No forged `met`.

### 6.3 Value disagreement — priority split, not evidence

Two reviewers approve the same version but rank "protect UX silence window" vs "protect
alert completeness" oppositely, each with grounds; the split is a priority choice.

```text
1. decision and baseline:   decision_id; baseline ref
2. options and evidence:    AB3@v3 refs; both review records attached as evidence
3. open points:             <ref:open/value-choice-silence-window>
4. conclusion and reasons:  evidence is adequate; the remaining split is priority
5. end state:               escalate-value-choice
6. next-step owner:         the decider who holds authority_ref — if that owner
                            participated in the argument, only non-participant
                            recommendations exist and the outcome stays escalated;
                            authorization tag: covered by verified existing authorization
7. invalidation/reopen:     owner changes the priority
8. archival state:          decision_record ref with no selection; terminal reasons list the
                            split explicitly
```

Projection: unmet terminal-side requirements `blocked` + `path_review_ref`,
`decision: blocked`, `next_action: null`.

### 6.4 Budget exhausted — deadline or quota reached mid-review

`deadline` arrives (or a budget counter exceeds policy) while AB2 still lacks one review and
the single allowed redivergence is spent.

```text
1. decision and baseline:   decision_id; baseline ref
2. options and evidence:    AB1/AB2 refs; unreviewed_versions names AB2@v2 missing reviewer
3. open points:             <ref:open/AB2-missing-review>, <ref:open/redivergence-spent>
4. conclusion and reasons:  no winner is forced; unreviewed versions and open points listed
5. end state:               stopped-budget
6. next-step owner:         original owner; resume only on re-approved budget, same
                            decision_id, accumulated consumption; authorization tag:
                            confirmed outside that authorization, needs separate authorization
7. invalidation/reopen:     budget re-approved → reopen appends reason, counters continue
8. archival state:          decision_record ref with no selection; usage.unknown records the
                            unmeasured tail (e.g. "expert_net_tokens.D.tail")
```

Projection: `dual_review`/`final_ballot` `blocked` + `path_review_ref`,
`decision: blocked`, `next_action: null`; `unreviewed_versions` lists every version whose
signoff is not `valid_for_current`.

## 7. What this guide is not

- Not a scheduler, dispatcher or gate: counting, wakeup, settlement and the fuse live in
  coordinator-loop.md and the runtime; this file only says what the host must record.
- Not a permission: convening a council, a `decided` terminal and a clean checker receipt
  each grant nothing toward writing, merging, deploying or closing anything.
- Not a fork of discussion.md: where the two disagree on general protocol, discussion.md
  and the pinned deployment policy win; where they disagree on council record shape,
  council-schema.md wins.
