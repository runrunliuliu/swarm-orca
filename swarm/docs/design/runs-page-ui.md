# Design: Runs page as a Board-first surface

**Status: the observation UI of §2–§5 is implemented** (§8), tracked as
[issue #192](https://github.com/runrunliuliu/swarm-orca/issues/192). The implementation is renderer
component work plus its unit tests: it adds no RPC, server projection, runner or Worker-protocol
change, and it authorizes no launch, deployment, restart or migration. #192 covers the
**Runs / Board observation UI**, not Worker protocol injection or a new server summary API. It extends
the presentation described in
[Peer Board §3.5B](peer-swarm-board.md#b-minimum-runsboard-view-m3) without changing its authority rules.

[Interactive mockup](assets/runs-page-mockup.html): standalone, synthetic data, state/theme controls.
Only demo controls, loaded-row filtering, post expansion and audit expansion are interactive; disabled
product controls are placeholders. PNGs are **design renders, not product E2E or live-run evidence**:

![Board ON: posts and operation-labelled access audit](assets/runs-page-board-on.png)
![Board OFF: matching selection and neutral configuration state](assets/runs-page-board-off.png)
![Refresh failed: retained observations explicitly marked stale](assets/runs-page-board-stale.png)

## 1. Verified motivation and corrections

Source paths below are repository-relative. Names identify the relevant definitions rather than
pinning line numbers that drift with edits.

| Fact | Reading entry / consequence |
| --- | --- |
| Board content is behind the selected Run's Board tab; the catalogue shows objective, ID and time. | `orca/src/renderer/src/components/runs/RunsPage.tsx`; improve discoverability and content hierarchy, rather than describing the trials section as a mandatory navigation step. |
| `runList` omits Board configuration. | `RunCatalogueRow` in `orca/src/renderer/src/lib/runs-wire-types.ts`; absence must not become OFF or zero. |
| `board_disabled` currently shares destructive failure styling with errors. | `RunBoardPanel.tsx` and `boardFailureKind` in `lib/peer-runs-projection.ts`; separate configuration from failure in the presentation. |
| Trial receipt/host summary `boardEnabled` is a configuration fact, not proof that inspection currently works. | `PeerTrialPanel.tsx`, `PeerTrialSummary` in `orca/src/shared/peer-trial.ts`. `orca/docs/reference/native-board.md` rejects inference from a **catalogue row**, not the display of recorded trial configuration. Keep the badge, label its meaning. |
| `PeerTrialStatusResult` has no `board.enabled` field; its `counts` describe planned peers/Runs/worktrees/limits, not posts. | `orca/src/shared/peer-trial.ts`. Do not invent `peerStatus.board.enabled` or trial post totals. |
| The documented M3 capture used a disabled Board and did not show posts. | [Peer Board §3.5C](peer-swarm-board.md#c-full-overview-m5--d7). This describes that fixture/run only, not all historical or deployed Boards. |
| Controller dispatch passes `plan["task"]["prompt"]`. | `swarm/peer_swarm/controller.py`, `_dispatch`. This does not establish whether the supplied prompt or a loaded skill teaches Board use. The CLI bundled Board guide already documents posting/browsing. ON permits sharing; it neither guarantees posts nor implies an empty Board. |

The prior draft's claims that the receipt badge was forbidden, that Board ON necessarily stayed empty,
and that no populated Board had ever existed were unsupported and are withdrawn. The design renders
also no longer depict a working per-Run stop button, an undefined global read ratio, or trial-level
post counts/deadlines without a verified source.

## 2. Scope and layout

Goal: make it easy to answer **who posted what, and what access operations were recorded**.
The Board is a Run-scoped, pull-only message board, not a transcript of all inter-Agent communication.
Mailbox messages, terminal output and model turns are not automatically copied here. Humans observe;
this design adds no human composer, push notification, Worker wakeup or reply-thread protocol.

- Desktop: a bounded two-column layout, rail around 300–324 px and a flexible detail pane. Trials
  and the host Run catalogue remain separately labelled in the rail, not one inferred hierarchy.
- Run selection shows its objective/ID/creation time and a prominent Board entry and summary. Only
  the selected Run is inspected for this first version; other Run rows show `—` for Board state.
  No all-Run fan-out request or durable renderer-owned catalogue cache is needed.
- Trial configuration belongs to the trial view. Existing trial Overview/stop routes stay trial-scoped;
  do not silently move them into the Run pane. An explicit `overview.members[].runId` binding may be
  used where present, but timestamps/objectives/counts are never a substitute. Missing links stay missing.
- Post title, author and body have more visual weight than diagnostic IDs/revision. Summary cells are
  **Posts · Worker accesses (list + read) · Revision · Observed at**. No global read ratio or latest-post
  claim: the first ascending metadata page does not establish the newest post when more pages exist.
- Narrow view: stack navigation above details; wrap meta and controls without horizontal page overflow.
  Search is explicitly over **loaded Runs**, not a promise of host-wide search. Do not claim a new
  keyboard shortcut such as Cmd-K without checking existing bindings.

## 3. Data and freshness contract

| Display | Authority | Missing / failure behaviour |
| --- | --- | --- |
| Trial “configured ON/OFF” | Recorded trial receipt or host `PeerTrialSummary.boardEnabled`; planned peer count from its resolved counts | Label as configuration, not liveness or current access. Missing stays unknown. |
| Selected Run Board status | Successful `boardInspect`, `counts.closedAt`, or authorized `board_disabled` response | Unsupported capability and access denial are separate states, not OFF. |
| Posts | `BoardInspectWire.counts.postCount` | Zero only after successful read. No posts matching a filter is not necessarily an empty Board. |
| Worker accesses | `counts.accessCount` | Includes both metadata `list` and body `read` operations, not unique readers or delivered messages. |
| Revision | `counts.revision` | Diagnostic value; never a proxy for post count. |
| Observed at | Client time of the successful observation, explicitly labelled | Preserve on refresh failure; a new failed attempt must not advance it. |
| Post metadata / body | `page.posts` / optional `post` detail | Body fetched only when opened. Follow cursors and `hasMore`; metadata and audit paging are separate. |
| Author | `authorDispatchId`, optionally an explicitly joined member label | Fall back to dispatch ID. Do not invent member identities. |
| Audit row | `accesses.accesses`: `operation`, `readerDispatchId`, `returnedIds`, `createdAt`, bytes | Label `list` as metadata browsing and `read` as body access. An unloaded/partial audit is not zero. |

Retaining the selected Run's last successful reply in component state is allowed and necessary for
stale presentation. It is not an independent source of truth. Key requests/state by execution host
and Run, reject late responses after selection/host changes, and clear unrelated observations. The
mockup switches complete synthetic scenarios; it never mixes one Run's heading with another's body.

### 3.1 State matrix

Configuration, Board closure and request freshness are separate dimensions; a single six-value
status enum cannot express them. Use these presentation cases and preserve their distinctions:

| Case | UI and data rule |
| --- | --- |
| Initial loading | Loading indicator; unknown counters, not an empty message or zero. |
| Disabled (`board_disabled`) | Neutral “Shared Board is off for this Run”; no post/audit controls. OFF is not proof of isolation from other communication channels. |
| Enabled, zero posts | Successful `postCount === 0`; neutral empty state. A filtered empty page uses “No matches”, not “No posts”. |
| Enabled, posts | Post list plus bounded, on-demand audit; totals and visible page length can differ and must be labelled. |
| Closed | Successful `counts.closedAt` shown with timestamp. Observer inspection remains readable; closure is not OFF, a fault, or proof all Workers exited. |
| Refresh failed, previous reply exists | Warning with original observation time and retained same-Run data marked stale. Do not replace it with zeros. |
| Initial read/transport failure | Explicit failure, retry control; no prior observations to display. |
| Access denied / caller-role mismatch | Explicit access state, no automatic role switching or retry workaround. Hide restricted content; do not label OFF or empty. |
| Capability unavailable | Explain unsupported host capability; do not offer unavailable actions or invent empty data. |

Additional codes must retain their actual meanings when returned. `board_snapshot_stale` refers to
an **export snapshot**, not a network timeout. `board_quota_exceeded` names a bound, whereas
`board_rate_limited` may carry `retryAt`; do not fabricate a retry clock for quota exhaustion.
A member's refusal/revocation is not observable just because this human opened `boardInspect`.
Observer reads do not consume the Worker access quota. Do not fabricate a “member hit quota” event
or revoked roster from an observer failure; absent an authoritative feed, omit that activity.

### 3.2 Audit and read ratios

First-version post rows: **sequence · title · tags · author dispatch · time**, with expandable body.
Audit is a separate expandable list, including raw operations and explicit paging/coverage. An access
record proves acceptance and response preparation, **not** delivery, understanding, adoption or a
causal communication path. Opening the observer UI does not create a Worker access row.

Read ratios are **deferred**. A future per-post ratio must use distinct member dispatches with
`operation === 'read'` for that post, exclude the author/self-reads, deduplicate repeated reads, and
divide by the fixed admitted roster excluding the author, per
[Peer Board §3.4](peer-swarm-board.md#34-caller-verification-isolation-and-audit-meaning).
Revocation does not shrink that fixed denominator. A one-member roster yields `N/A`; missing roster
or incomplete audit coverage is `unknown` (or hidden), never an exact zero. One audit page is not a
complete history. No global aggregate ratio is defined or displayed by #192.

## 4. Visual direction

Preserve the restrained blue-accent dark direction, but treat mockup hex values as **proposed swatches**,
not proof that these exact tokens already exist in Orca. Implementation maps roles to existing theme
tokens and checks both themes. Main content text must meet 4.5:1, focus/control indicators 3:1 where
applicable; semantic colour is always accompanied by text/shape.

- Layer canvas, surface, hover and selection; use a soft accent selection with a leading bar rather
  than a large near-white tab. Body/author/time stay legible, not decorative faint text.
- Green for observed open/healthy state, amber for stale, red for actual errors. Configuration OFF
  stays neutral. User-authored tags are neutral labels, not trusted lifecycle/evaluation states.
- Mockup dark examples on `#161616`: meta `#a3a3a3` ≈7.17:1, body `#d6d6d6` ≈12.45:1,
  accent `#6aa8ff` ≈7.46:1. These sample pairs are **not a whole-page accessibility certification**;
  translucent surfaces, light mode, disabled controls, focus and zoom must be checked separately.

## 5. Implementation boundaries

Likely UI touchpoints: `orca/src/renderer/src/components/runs/RunsPage.tsx`,
`PeerTrialsSection.tsx`, `PeerTrialPanel.tsx`, `RunBoardPanel.tsx` and adjacent tests. Component names
are implementation choices, not mandated new abstractions.

- Scope includes layout, copy, selected-Run observation flow, audit presentation and accessibility;
  it is not “pure styling with no behaviour/copy changes”. Preserve existing trial/Worker routes.
- Keep meaningful `data-*` test hooks and tab/selection semantics. Use keyboard-accessible controls,
  visible focus and labelled filters; no custom clickable list items without keyboard behaviour.
- Use existing i18n/theme conventions. Render bodies as untrusted text/sanitized Markdown; no script,
  command/diff execution or automatic remote image loading. Do not add a human posting path.
- No usable “Stop Run” control until an authorized per-Run route actually exists. Do not relabel a
  trial stop action as a Run stop. No product Agent startup is needed to correct this design.

## 6. Acceptance for future implementation (not executed by this document)

1. Cover every state in §3.1, including OFF vs empty vs closed, initial loading/failure, stale and
   denied/unsupported. Verify counts and observation times, not just text/CSS. A structured disabled
   response may still be classified internally; its **presentation** must not be a destructive error.
2. Switch Run and execution host during pending reads: no late-response leakage, no stale heading,
   no borrowed trial/Worker counts, no previous-Run body in a denied/unknown pane.
3. Verify paginated posts, filtered-empty results and independent audit paging. Test `list` and `read`
   labels, partial audit coverage and duplicate/self-read records without manufacturing readership.
4. Add a populated Board fixture with authorized synthetic members posting at least two messages and
   performing both list and body-read operations; confirm observer opening changes no access count.
   Product E2E evidence uses the shared capture helper per [e2e evidence](../testing/e2e-evidence.md).
   A synthetic fixture is UI/native-path evidence, not real-Agent collaboration acceptance.
5. Exercise narrow/wide layouts, light/dark themes, zoom, keyboard selection/expansion and focus.
   Images must agree with selected IDs, counts, timestamps and enabled controls. Run relevant
   component/E2E checks when implementing; these design PNGs are not substitutes.

## 7. Separate follow-ups, not prerequisites bundled into #192

- **Worker collaboration instructions:** inspect the actual supplied prompt, skills and native usage
  before deciding what is missing. CLI `--from`, when supplied, takes a **caller handle**, not a
  dispatch ID; a handle alone does not manufacture membership/session authorization. Protocol
  changes need their own scope and tests, not the unsupported claim “without injection no posts”.
- **Catalogue summaries / cross-Run feed:** a complete all-Run view needs an explicit bounded read
  strategy and error isolation, or a separately reviewed server projection. N per-Run requests are
  technically possible, not automatically acceptable. Neither is required by this first version.
- **Per-post ratios:** require the complete, defined evidence in §3.2; no inferred “team knowledge”.

The historical Board protocol and M3 evidence are not rewritten by these corrections. This proposal,
mockup and #192 must remain aligned, with synthetic data explicitly distinguished from live facts.

## 8. Implementation status

The observation surface of §2 was built from this design, in `orca/src/renderer/src`:

| §2–§5 requirement | Where it lives | What the component tests pin |
| --- | --- | --- |
| Two-column layout: rail (trials + host catalogue, separately labelled) and detail pane; narrow screens stack | `components/runs/RunsPage.tsx` | trial and Run selection are exclusive; a trial refresh never replaces a selected Run; copying the rail filter covers loaded rows only |
| Selected Run summary `Posts · Worker accesses (list + read) · Revision · Observed at`, `—` when unobserved | `components/runs/RunBoardSummary.tsx`, `RunsCatalogue.tsx` | counters are `—` before the reply and after a hiding refusal; an uninspected Run row stays `—` |
| §3.1 state matrix (loading, OFF, empty, posts, closed, stale, initial failure, denied, unsupported) | `lib/board-observation.ts` | presentation matrix, refusal groups and coverage are unit-tested; OFF is neutral, denied/unsupported hide content, a failed refresh keeps the reply and its observation time |
| Posts as metadata, body only when opened, untrusted rendering | `components/runs/RunBoardPosts.tsx`, `BoardPostBody.tsx` | body fetch is on demand; remote images stay placeholders |
| Audit `list` vs `read`, reader, returned ids, time, paging coverage | `components/runs/RunBoardAudit.tsx` | both operations are labelled and counted separately; partial coverage is stated; no readership ratio |
| Request isolation across Run/host/filter changes | `RunBoardPanel.tsx` | a late reply from the previous Run is dropped; state is reset per Run |

Two rules the component tests pin because they are easy to get wrong:

- A refusal (`board_disabled`, access denied, missing capability) is Board-wide on **every** inspect
  path — main page, post body and audit page. Content already served is removed and a reply still in
  flight is dropped, so an older successful answer cannot revive it. Only a transport failure stays
  local to the request that failed.
- A refresh that supersedes an in-flight page clears that page's loading state (otherwise a button
  stays disabled), and audit rows are re-read for the new reply instead of being presented with the
  new counters as one snapshot; while a failed refresh is being shown as stale, the audit says its
  rows predate it.

Narrow-width evidence has one shell constraint worth recording: at a 600 px window the workspace
sidebar does not collapse by itself, so the page keeps only ~110 px. The captured narrow state uses
the product's own sidebar toggle first — that is a supported control, not a new behaviour added for
the screenshot — and the page header wraps so the `Runs` heading keeps a non-zero width.

Not done, and not claimed: no product E2E capture (shared helper, `docs/testing/e2e-evidence.md`), no
real Agent posted to a Board, no regenerated PNGs (the images above remain design renders of synthetic
data), no deployment, no Worker-protocol change, and none of the §7 follow-ups. The tests above are
component/unit evidence, not live collaboration acceptance.

## 9. Readability and information-architecture refinement (post-#192)

**Status: proposed design refinement (not yet implemented).** Pure renderer layout and presentation
work under `orca/src/renderer/src/components/runs/`; adds no RPC, server projection, runner, or
Worker-protocol change, and preserves every authority and freshness invariant in §2–§5.

### 9.1 Observed readability gaps in the #192 implementation

Real-world inspection of the implemented `Runs` page with ~10 Peer trials and ~10 host Runs surfaced
five structural readability issues:

1. **Unbounded vertical stacking below `46rem`:** `RunsPage.tsx` switches to a side-by-side layout
   only at `@[46rem]/runs-page:flex-row`. In narrower panes, both full lists (`PeerTrialsList` and
   `RunsCatalogue`) stack with no height bound above `PeerTrialDetail` / `RunDetailPane`, pushing
   the selected item's detail two screens below the fold.
2. **Indistinguishable repeated Trial rows:** `PeerTrialsSection.tsx` renders `entry.trialId` and
   `"<N> planned peers · configuration only"` while omitting `entry.recordedAt` and a short
   `entry.launchId`. Repeated runs of the same `trialId` appear identical in the list.
3. **Contract disclaimers dominate primary content:** boundary explanations (`"nothing here is cached
   or inferred"`, `"configuration only"` repeated on every row, `"Trials and the host catalogue are
   separate lists…"`, `"— = no Board observation…"`, `"working/archive directory not reported…"`,
   `"This stops the trial through its supervised scheduler…"`) occupy primary body space instead of
   secondary disclosure, lowering signal-to-noise ratio.
4. **Two competing full lists in one rail:** showing both lists expanded simultaneously splits focus
   and consumes vertical space; in `RunsCatalogue`, the trailing `—` column has no header, so its
   meaning is unclear until the footer note at the bottom of the list.
5. **Uneven detail-card density and truncated activity feed:** in `PeerTrialPanel.tsx`, the 2/4-column
   `dl` stretches labels and counts across wide gaps and wraps unevenly; in `PeerOverviewPanel.tsx`,
   `LIVE ACTIVITY` repeats the full `YYYY-MM-DD HH:MM:SS.mmmZ` ISO string on every row, crowding out
   event names (`archive_held_unrel…`, `trial_stopping · sc…`) while repeating the same state word
   underneath.

### 9.2 Design direction (borrowing `huggingface/msgboard`'s workspace clarity)

Adopt the high-signal workspace skeleton of a minimalist Slack/msgboard observation view **without**
importing its bidirectional chat semantics:

- **Adopt:** a clean, narrow navigation rail with scannable 2-line rows; dominant detail/content
  area visible above the fold; compact summary header + tabbed content views (`Board` / `Workers` /
  `Activity`); progressive disclosure (`?` tooltips and collapsible `Diagnostics`) for static
  protocol explanations.
- **Do not adopt:** no human composer, no DMs, no `@` push notifications or Worker wakeups, no
  inferred trial → Run hierarchy, and no fabricated live state from a host listing.

### 9.3 Concrete UI changes

| Area | Current (`#192`) | Refined design |
| --- | --- | --- |
| Rail lists (`RunsPage.tsx`) | `PeerTrialsList` and `RunsCatalogue` stacked open together | Segmented tab switch in the rail: `Peer Trials (N)` \| `Runs (N)` (each keeps its own refresh/filter/pagination and separate authority, without an inline disclaimer between them) |
| Narrow pane (`< 46rem`) | Full rail stacked unboundedly above detail | Master-detail switch (selecting an item shows detail immediately with a `← Back` bar) or a bounded collapsible list sheet, so detail is always visible above the fold |
| Trial row (`PeerTrialsSection.tsx`) | `trialId` + `Board configured ON` / `2 planned peers · configuration only` | Line 1: `trialId` + compact `Board ON` / `OFF` badge (tooltip states recorded config only) + launch state pill when known. Line 2: short timestamp (`MM-DD HH:mm`, full ISO on hover) · short `launchId` · `<N> peers` |
| Run row (`RunsCatalogue.tsx`) | Unlabelled trailing `—` + footer legend | Explicit subtle column/header label or tooltip on the Board status badge; keep `—` for uninspected rows without a permanent multi-line footer |
| Contract disclaimers | Inline body text across header, rows, detail card, and stop button | Move static protocol explanations to `?` info tooltips (header, `Stop trial` button, `Board ON/OFF` badge) and a collapsed-by-default `Details / Diagnostics` disclosure (host-omitted paths, raw `launchId`, `planSha256`, scheduler provenance) |
| Trial header & counts (`PeerTrialPanel.tsx`) | Stretched `dl` grid with wide label-to-value gaps | Compact stacked metric cells (label above value) or inline summary strip (`2 peers · 1 run · 2 worktrees · ≤2 workers`) aligned cleanly with the `Stop trial` action |
| Live activity (`PeerOverviewPanel.tsx`) | Full ISO timestamp per row + truncated event names + redundant sub-state line | Short time (`HH:mm:ss`, full ISO on hover; date separator only when day changes), full readable event name without mid-word clipping, and omit the secondary status line when it duplicates the event label |

### 9.4 Preserved invariants

- All §2–§5 rules remain unchanged: no inferred trial → Run link, no background fan-out `boardInspect`
  across unselected Runs, no human posting path, `board_disabled` stays neutral, stale data retains
  its original observation timestamp, and all interactive controls keep keyboard navigation, visible
  focus, and meaningful `data-*` test hooks.
