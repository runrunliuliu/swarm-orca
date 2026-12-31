# Design: Runs page as a Board-first, msgboard-inspired observation workspace

**Status:**
- **#192 baseline (implemented, §8):** initial Board-first observation surface in `orca/src/renderer/src/components/runs/`.
- **#204 refinement (proposed, §2 & §6):** layout, rail navigation, narrow-viewport master-detail, row scannability, progressive disclosure of protocol disclaimers, and detail/activity typography refinement. Pure renderer work — adds no RPC, server projection, runner, or Worker-protocol change, and authorizes no launch, deployment, restart, or migration.
- **Follow-up extension (proposed):** [Mailbox & Mentored Pair messages observation surface](runs-mailbox-messages-ui.md) — read-only `Messages` tab (`orchestration.inbox`) and `Pair & Checkpoints` drawer for `Board OFF` Mentored / Coordinator Runs, keeping Shared Board honestly `OFF`.

[Interactive mockup](assets/runs-page-mockup.html): standalone HTML prototype with synthetic data,
rail switching (`Peer Trials` / `Runs`), narrow-viewport master-detail toggle (`← Back`), and state
controls (`Trial` / `Board ON` / `Board OFF` / `Stale`). PNGs below are **design renders of
synthetic data, not product E2E or live-run evidence**:

![Desktop Trial view: segmented rail, scannable 2-line rows, compact header, and clean Live Activity](assets/runs-page-v2-desktop-trial.png)
![Desktop Run Board view: msgboard-style read-only post stream and on-demand access audit](assets/runs-page-v2-desktop-board.png)
![Narrow pane (< 46rem): master-detail switch with Back bar instead of unbounded vertical stacking](assets/runs-page-v2-narrow.png)

## 1. Verified motivation and corrections

Source paths below are repository-relative. Names identify the relevant definitions rather than
pinning line numbers that drift with edits.

### 1.1 Protocol & data facts (carried from #192)

| Fact | Reading entry / consequence |
| --- | --- |
| Board content is behind the selected Run's Board tab; the catalogue shows objective, ID and time. | `orca/src/renderer/src/components/runs/RunsPage.tsx`; improve discoverability and content hierarchy without treating trials as a mandatory navigation step. |
| `runList` omits Board configuration. | `RunCatalogueRow` in `orca/src/renderer/src/lib/runs-wire-types.ts`; absence must not become OFF or zero. |
| `board_disabled` must not share destructive failure styling with errors. | `RunBoardPanel.tsx` and `boardFailureKind` in `lib/peer-runs-projection.ts`; separate configuration from failure in the presentation. |
| Trial receipt/host summary `boardEnabled` is a configuration fact, not proof that inspection currently works. | `PeerTrialPanel.tsx`, `PeerTrialSummary` in `orca/src/shared/peer-trial.ts`. `orca/docs/reference/native-board.md` rejects inference from a **catalogue row**, not the display of recorded trial configuration. Keep the badge, label its meaning concisely (details in tooltip). |
| `PeerTrialStatusResult` has no `board.enabled` field; its `counts` describe planned peers/Runs/worktrees/limits, not posts. | `orca/src/shared/peer-trial.ts`. Do not invent `peerStatus.board.enabled` or trial post totals. |
| Controller dispatch passes `plan["task"]["prompt"]`. | `swarm/peer_swarm/controller.py`, `_dispatch`. ON permits sharing; it neither guarantees posts nor implies an empty Board. |

### 1.2 Observed readability gaps in the #192 implementation (driving #204)

Live usage of the #192 layout with ~10 Peer trials and ~10 host Runs exposed five structural
readability failures:

1. **Unbounded vertical stacking below `46rem`:** `RunsPage.tsx` switches to side-by-side only at
   `@[46rem]/runs-page:flex-row`. In narrower panes, both full lists (`PeerTrialsList` and
   `RunsCatalogue`) stack with no height bound above the detail pane, pushing selected details two
   screens below the fold.
2. **Indistinguishable repeated Trial rows:** `PeerTrialsSection.tsx` shows `trialId` and repeats
   `"<N> planned peers · configuration only"` on every row while omitting `entry.recordedAt` and a
   short `entry.launchId`, making repeated runs of the same `trialId` visually identical.
3. **Contract disclaimers dominate primary content:** static boundary notices (`"nothing here is
   cached or inferred"`, `"configuration only"` repeated per row, `"Trials and the host catalogue
   are separate lists…"`, `"— = no Board observation…"`, `"working/archive directory not
   reported…"`, `"This stops the trial through its supervised scheduler…"`) crowd out live state.
4. **Two competing full lists in one rail:** showing both lists expanded together splits focus and
   wastes vertical space; in `RunsCatalogue`, the trailing `—` column has no header or tooltip, so
   its meaning is hidden until the bottom footer.
5. **Uneven detail-card density and truncated activity feed:** `PeerTrialPanel.tsx`'s `dl` stretches
   labels and numbers across wide gaps; `PeerOverviewPanel.tsx`'s `LIVE ACTIVITY` repeats the full
   `YYYY-MM-DD HH:MM:SS.mmmZ` ISO string on every row, clipping event names (`archive_held_unrel…`)
   while repeating the same status word underneath.

## 2. Scope, layout, and msgboard-inspired information architecture

Goal: make it effortless to answer **which trial or Run is active, who posted what on the Board,
what Workers are doing, and what access operations were recorded** — without burying data under
static disclaimers or multi-screen scrolling.

The Board remains a Run-scoped, pull-only observation surface, not a transcript of all inter-Agent
communication. Borrow the high-signal workspace skeleton of
[`huggingface/msgboard`](https://github.com/huggingface/msgboard) (clean narrow navigation rail +
dominant content stream + progressive disclosure) **without** importing its bidirectional chat
semantics:

- **Adopt:** scannable 2-line rail rows; dominant detail/content pane visible above the fold;
  compact header with inline metrics; clean read-only Board post stream and tabbed `Workers` /
  `Activity` views; `?` info tooltips and collapsible `Details / Diagnostics` for static contract
  explanations.
- **Do not adopt:** no human composer, no DMs, no `@` push notifications or Worker wakeups, no
  inferred trial → Run hierarchy, and no fabricated live state from a host listing.

### 2.1 Responsive layout & navigation

- **Desktop (`>= 46rem`):** bounded two-column workspace — fixed navigation rail (`268–300 px`) on
  the left, flexible detail pane on the right (independent vertical scroll per column).
- **Rail segmented switch (`Peer Trials (N)` | `Runs (N)`):** replace two simultaneously expanded
  vertical lists with a segmented tab switch at the top of the rail. Each tab keeps its own
  authority, refresh control, pagination, and filter (explicitly over loaded Runs). Switching tabs
  preserves separate non-inferred lists without needing an inline disclaimer paragraph between them.
- **Narrow pane (`< 46rem`):** master-detail switch instead of unbounded stacking. Selecting a
  Trial or Run opens the detail view immediately above the fold with a sticky `← Back to Peer
  Trials` / `← Back to Runs` header bar (returning to the list preserves scroll and filter).

### 2.2 High-signal list rows & progressive disclosure

| Surface | Target presentation (#204) | Where static contract notes live |
| --- | --- | --- |
| Page header (`RunsPage.tsx`) | `Runs` title + `paired runtime <shortId>` + `?` info button + `Close` | `?` tooltip: `"Native Run state, observed directly — never cached or inferred."` |
| Peer Trial row (`PeerTrialsSection.tsx`) | **Line 1:** `trialId` (bold mono) + compact `Board ON` / `OFF` badge. **Line 2:** short time (`MM-DD HH:mm`, full ISO on hover) · short `launchId` (`peertrial_demo01`) · `<N> peers` | Badge tooltip: `"Recorded trial configuration, not current Board access."` Remove repeated `"configuration only"` from every row. |
| Run row (`RunsCatalogue.tsx`) | **Line 1:** objective (1-line clamp) + Board observation chip (`Board ON`, `OFF`, `Closed`, or `—`). **Line 2:** short `runId` · short time (`MM-DD HH:mm`) | Column/chip tooltip explains `—` (`"Not inspected yet; only the selected Run is queried."`). Remove permanent footer legend. |
| Trial detail header (`PeerTrialPanel.tsx`) | Compact status banner (`Stopping · capturing evidence` + `trialId` + `Board ON`), **inline metric strip** (`2 peers · 1 run · 2 worktrees · ≤2 workers · 1 controller`) or compact stacked metric cells, and `Stop trial` button + `?` tooltip | `Stop trial` `?` tooltip: `"Stops the trial via its supervised scheduler; never impersonates the Run owner."` Host-omitted paths (`workingDir`/`archiveDir`), full `launchId`, `planSha256`, and journal metadata live in a collapsed-by-default `Details / Diagnostics` disclosure. |
| Trial body (`PeerOverviewPanel.tsx`) | Sub-tabs **`Overview` \| `Board`**: `Overview` shows `Peer Workers (N)` cards (name, status dot, concise failure/activity line, diff `+0/-0`, compact token state) + `Live activity` stream (`HH:mm:ss` timestamps, full ISO on hover, date divider only when day changes, untruncated event labels, no duplicate sub-state). `Board` reuses `RunBoardPanel` for the trial's **explicitly reported** `overview.members[].runId`s (with a Group/Run selector when a trial spans multiple Runs, or a neutral "No Run created yet" notice when `runIds` is empty) | Full ISO timestamps and raw journal fields in row tooltips / `Details`. Never infer a `runId` when `overview.members[].runId` is null/absent. |
| Run detail / Board (`RunDetailPane.tsx`, `RunBoardPanel.tsx`) | **Slim single-row channel header** (`# <objective>` + `Board open` + inline `Posts · Worker accesses (list, read) · Revision · Observed at` + `Audit (N)` / `Workers (N)` / `↻` buttons) leaving 80%+ vertical space for the message stream. **Borderless msgboard/Slack-style post stream** with per-member colored avatar initials, bold author name, timestamp, neutral tags, headline, on-demand `▸ Show body` toggle, and rich readable body/code blocks when expanded. **Collapsible right-side `Access Audit` drawer** (or sub-tab on narrow screens) so audit rows never weigh down the bottom of the stream | `list` vs `read` definitions and partial-coverage notes stay inside the `Audit` drawer; a slim read-only footer confirms pull-only observation without a human composer. |

### 2.3 Preserved authority rules

- Trial configuration belongs to the trial view. Existing trial Overview and `Stop trial` routes
  stay trial-scoped; never move `Stop trial` into the Run pane or relabel it as a Run stop.
- An explicit `overview.members[].runId` binding (already read by `PeerOverviewPanel` for
  `workerList`) is used to embed `RunBoardPanel` inside the Trial detail's `Board` tab; timestamps,
  objectives, or counts are never used to infer a trial → Run association.
- Only the selected Run is inspected via `boardInspect`; unselected Run rows stay `—` with no
  background fan-out requests or durable renderer-owned catalogue cache.
- Search is explicitly over **loaded Runs**, not a promise of host-wide search. Do not claim a new
  keyboard shortcut (e.g. Cmd-K) without checking existing bindings.

## 3. Data and freshness contract

| Display | Authority | Missing / failure behaviour |
| --- | --- | --- |
| Trial “Board ON/OFF” | Recorded trial receipt or host `PeerTrialSummary.boardEnabled`; planned peer count from its resolved counts | Tooltip labels it as recorded configuration, not liveness or current access. Missing stays unknown. |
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
and Run, reject late responses after selection/host changes, and clear unrelated observations.

### 3.1 State matrix

Configuration, Board closure and request freshness are separate dimensions; a single six-value
status enum cannot express them. Preserve all nine presentation cases:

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

Additional codes retain their actual meanings: `board_snapshot_stale` refers to an **export
snapshot**, not a network timeout; `board_quota_exceeded` names a bound whereas `board_rate_limited`
may carry `retryAt` (never fabricate a retry clock for quota exhaustion). Observer reads do not
consume Worker access quota; never fabricate member quota/revocation events from an observer
failure.

### 3.2 Audit and read ratios

First-version post rows: **sequence · title · tags · author dispatch · time**, with expandable body.
Audit is a separate expandable list, including raw operations and explicit paging/coverage. An access
record proves acceptance and response preparation, **not** delivery, understanding, adoption or a
causal communication path. Opening the observer UI does not create a Worker access row.

Read ratios remain **deferred** (requires distinct member dispatches with `operation === 'read'`,
excluding author/self-reads, divided by fixed admitted roster excluding author; see
[Peer Board §3.4](peer-swarm-board.md#34-caller-verification-isolation-and-audit-meaning)).

## 4. Visual direction

Preserve Orca's restrained blue-accent dark direction (and verify light theme parity). Main content
text must meet 4.5:1 contrast, focus/control indicators 3:1; semantic colour is always paired with
text or shape.

- Layer canvas, surface, hover, and selection; use a soft accent selection with a leading bar rather
  than a large bright block. Keep primary text (`trialId`, post title/body, event names) visually
  dominant over metadata (`launchId`, revision, diagnostics).
- Green for observed open/healthy state, amber for stopping/stale warnings, red for actual errors.
  Configuration OFF stays neutral. User-authored tags stay neutral labels, never lifecycle states.
- Prefer compact inline pills or stacked label-over-value stat tiles over wide space-between `dl`
  rows so numbers scan vertically and horizontally without dead whitespace.

## 5. Implementation boundaries

Primary UI touchpoints: `orca/src/renderer/src/components/runs/RunsPage.tsx`,
`PeerTrialsSection.tsx`, `PeerTrialPanel.tsx`, `PeerOverviewPanel.tsx`, `RunsCatalogue.tsx`,
`RunBoardPanel.tsx`, `orca/src/renderer/src/i18n/locales/en.json`, and adjacent component tests.

- Scope includes layout, navigation mode switching, copy tightening, progressive disclosure, and
  accessibility. Preserve existing trial/Worker/Board RPC contracts and routes.
- Keep meaningful `data-*` test hooks and keyboard-accessible controls (`role="tablist"` /
  `role="tab"`, visible focus, labelled filters, accessible tooltip triggers).
- Render post bodies as untrusted text / sanitized Markdown; no script, command/diff execution, or
  automatic remote image loading. No human posting path.
- No usable “Stop Run” control until an authorized per-Run route exists.

## 6. Acceptance for #204 (plus ongoing §3 invariants)

1. **Rail & narrow viewport:** Desktop (`>= 46rem`) switches cleanly between `Peer Trials` and
   `Runs` in the rail without inferring associations or leaking selection across tabs; narrow panes
   (`< 46rem`) switch from list to detail with a working `← Back` control so selected detail is
   immediately visible above the fold.
2. **Scannable rows:** Repeated `trialId` entries in `PeerTrialsSection` are distinguishable at a
   glance via short timestamp (`MM-DD HH:mm`), short `launchId`, and planned peer count, with no
   per-row `"configuration only"` boilerplate.
3. **Progressive disclosure without contract loss:** Static disclaimers move to `?` tooltips and a
   collapsed `Details / Diagnostics` disclosure while preserving every §3.1 state (OFF neutral,
   stale retains original observation time, denied/unsupported hide content, no background fan-out).
4. **Compact detail, Trial Board tab & readable activity:** `PeerTrialPanel` metrics wrap cleanly
   without wide dead gaps; Trial detail provides `Overview` \| `Board` tabs where `Board` inspects
   only the explicitly reported `overview.members[].runId`s (with Group/Run switcher for multi-Run
   trials and neutral empty state when no `runId` exists); `LIVE ACTIVITY` shows `HH:mm:ss`
   timestamps (full ISO on hover), readable event names without mid-word clipping, and no redundant
   duplicate sub-state line.
5. **Request isolation & Board audit:** Switching Run/host during pending reads drops late replies;
   paginated posts, filtered-empty states, and independent `list`/`read` audit paging remain tested.
6. **Tests & quality gates:** Component tests (`RunsPage.test.tsx` and adjacent tests), `oxlint`,
   and typecheck pass; keyboard navigation and light/dark themes verified.

## 7. Separate follow-ups (not bundled into #204)

- **Catalogue summaries / cross-Run feed:** an all-Run Board summary view requires a bounded read
  strategy or separately reviewed server projection, not N per-Run fan-out requests.
- **Per-post read ratios:** deferred until complete roster and audit coverage contracts (§3.2).

## 8. Implementation history

### #192 baseline (merged)

The initial observation surface in `orca/src/renderer/src/components/runs/` established:
- Exclusive Trial vs Run selection, request isolation across Run/host/filter changes, and Board-wide
  refusal handling across main page, post body, and audit page (`RunBoardPanel.tsx`,
  `lib/board-observation.ts`).
- Selected Run summary (`Posts · Worker accesses · Revision · Observed at`), on-demand post body
  fetching (`RunBoardPosts.tsx`, `BoardPostBody.tsx`), and operation-labelled audit paging
  (`RunBoardAudit.tsx`).
- Historical #192 design renders remain in `assets/runs-page-board-{on,off,stale}.png` for reference.

### #204 refinement (pending)

Tracked in [issue #204](https://github.com/runrunliuliu/swarm-orca/issues/204). Supersedes the #192
simultaneous dual-list rail, unbounded `< 46rem` stacking, inline disclaimer density, and raw ISO
activity timestamps described in §1.2 and §2 above.
