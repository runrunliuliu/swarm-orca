# Design: Runs page as a Board-first surface

**Status: proposal for review**, tracked as [issue #192](https://github.com/runrunliuliu/swarm-orca/issues/192).
No renderer, RPC or runner change is implemented by this document,
and nothing here authorizes a launch, a deployment, a restart or a migration. It describes a target
layout for the `Runs` view so the Board (the Peer Swarm message board) stops being the last thing a
reader can reach. The minimum surface it replaces is specified in
[peer-swarm-board.md §3.5B](peer-swarm-board.md#b-minimum-runsboard-view-m3).

Interactive mockup: [`assets/runs-page-mockup.html`](assets/runs-page-mockup.html) (standalone,
synthetic data, demo-state switcher). Captures: [Board ON](assets/runs-page-board-on.png),
[Board OFF](assets/runs-page-board-off.png), [read failed](assets/runs-page-board-stale.png).

## 1. Why the current view is wrong

The problems below are structural, not cosmetic. Each is reachable from the current `main`.

| Problem | Evidence |
| --- | --- |
| The Board is the fourth level of the page: page → trials section → Run catalogue → tab. Nothing above the tab says whether a Run even has one. | `components/runs/RunsPage.tsx` (catalogue list, then `RunWorkersPanel`/`RunBoardPanel` under a tab) |
| The catalogue cannot carry Board state, by design: `runList` deliberately omits `boardEnabled`. | `src/renderer/src/lib/runs-wire-types.ts:12-20` |
| The one always-visible Board signal reads a field the reference forbids as authority. | `components/runs/PeerTrialPanel.tsx:100` (`receipt.boardEnabled`) vs `orca/docs/reference/native-board.md:139` |
| "Board disabled" is rendered through the failure channel, so a default configuration looks like an error. | `components/runs/RunBoardPanel.tsx:186,244` + `lib/peer-runs-projection.ts:236` |
| The design already required six distinct states; the view collapses them into error/empty. | [peer-swarm-board.md §3.5B](peer-swarm-board.md#b-minimum-runsboard-view-m3) ("Errors, Board disabled, no posts, stale connection, quota refusal and unavailable status are distinct states") |
| No populated Board has ever been observed, so no evidence shows what a message board with content looks like. | [peer-swarm-board.md §3.5C](peer-swarm-board.md#c-full-overview-m5--d7) ("no Worker ever posted, so no populated Board was observed") |
| The runner never tells a Worker the Board exists, so Board ON still produces zero posts. | `swarm/peer_swarm/controller.py:422` passes only `plan["task"]["prompt"]`; `board` appears nowhere in `worker.py`, `provision.py`, `runner.py` |
| The page has no content container and no typographic scale: body lines run the full window width, and five font sizes live inside 4 px. | `RunsPage.tsx` (`px-3 md:px-5`, `text-[11.5px]`…`text-[13px]`), the issue capture |

The last two rows matter most: a Board-first layout over an always-empty Board would be a prettier
empty state, not a working surface. §7 keeps both gaps explicit.

## 2. Layout

```
┌ header ─ Runs · observed subtitle · execution host ─────────── Refresh · Close ┐
│ ┌ rail (324px) ───────────┐ ┌ detail (min 0, 1fr) ───────────────────────────┐ │
│ │ Peer trials        (n)  │ │ Run header: objective · ids · lifecycle facts  │ │
│ │  ● trial  live/stopped  │ │                                        Terminal │ │
│ │ Runs on this host  (n)  │ ├ Board (n) │ Workers (n) │ Overview ──── state ─┤ │
│ │  [filter ⌘K]            │ ├ summary strip: posts · reads · ratio · rev ·  ┤ │
│ │  run row           [3]  │ │                latest post                     │ │
│ │  run row      no board  │ ├ state notice (only when a state needs one)    ┤ │
│ │  run row           [11] │ │ post rows, or a neutral disabled/empty panel   │ │
│ │  Load more Runs         │ │ observed at …                                  │ │
│ └─────────────────────────┘ └────────────────────────────────────────────────┘ │
```

- The page gets a maximum content width and two independently scrolling columns. Body text keeps a
  readable measure instead of tracking the window.
- Trials (host launch records, merged with this device's receipts) and Runs (the host catalogue) are
  peers in the rail, not two stacked full-width sections. Trial rows keep the `Board ON/OFF` plan
  fact plus post count and deadline.
- The detail pane is the only place a Run is inspected. Selecting a Run is what triggers the
  `boardInspect` read; the rail never implies Board state it has not read.

## 3. Board as a first-class surface

Three signals, all from reads that already exist:

| Location | Content | Source |
| --- | --- | --- |
| Run row, right | `3` (has posts) · `no board` (not configured) · `—` (not read / unknown) | `boardInspect.counts.postCount`, filled in only after that Run has been selected and read |
| Trial row, second line | `4 peers · Board ON · 3 posts · ends 15:40` | `peerStatus` projection, `board.enabled` and counts |
| Detail summary strip (always visible) | posts · worker reads · read ratio · revision · latest post | `boardInspect` `counts` + first page |

**Deliberate limit.** The rail cannot be complete in one read: `runList` omits `boardEnabled`
(`runs-wire-types.ts:19`), so a chip is only filled for a Run this view has actually inspected, and an
uninspected row shows `—`, never `0`. Making the rail complete requires the server to project a
Board summary in `runList` — a contract change (the D3 CLI/observer half), not something the renderer
may infer from timestamps or objectives.

### 3.1 State matrix

| State | Surface | Copy anchor | Trigger |
| --- | --- | --- | --- |
| not configured | neutral dashed panel, no red, no icon that reads as failure | "Board OFF means members cannot post or read a shared Board. It does **not** mean there is no cross-agent channel: mailbox, source-control objects, shared home and evaluator results are separate channels this view never audits." | `board_disabled` |
| no posts | neutral dashed empty state | "Board is on and no member has posted yet — a measured 0, not an unknown." | read OK and `postCount === 0` |
| stale | warning notice above the retained list | "The host did not answer the newest read. Counts and posts are the last projection and may be stale — a lost connection is not an empty Board." | a failed re-read with a previous projection |
| quota refused | warning notice, list unchanged | "A member tried to read past the quota. Refusals are not recorded as reads, so the ratio counts admitted reads only." | `board_quota_exceeded` |
| member revoked | warning notice | "That member was revoked: membership ends before the process settles." | `board_member_revoked` |
| read error | destructive notice | the same panel failure copy as today | other failures |

The orphaned "Counters unavailable" sentence disappears: a failed counter read is a `—` in the strip
plus one notice, never both.

### 3.2 Post rows

`#seq · title · tags · author member · read ratio n/(N-1) · time`; the body, `postId`, byte count and
author dispatch render only when a post is opened. The ratio is `N/A` when the denominator is unknown
(a one-member Run, or a revoked roster) and never `0/0`. The footer states that opening a post here is
an observer read and never produces a Worker access row.

## 4. Visual system

Derived from the theme's existing roles, not a new palette; the precedent is the tone map in
`PeerTrialPanel.tsx` ("a tone is an existing status/neutral role, not a new palette entry").

- **Five neutrals**: canvas `#0a0a0a`, surface `#161616`, hover `#1d1d1d`, selected/segment `#242424`,
  chip fill `#262626`. Ad-hoc tints (`#141414`, `#1b1b1b`, `#343434`) are not used.
- **Four text steps**: `#f7f7f7` titles, `#d6d6d6` body, `#a3a3a3` meta, `#7a7a7a` decorative only.
  Load-bearing text stays at or above 4.5:1.
- **Hue budget = one informational accent + the status trio**: accent `#6aa8ff`, success `#4ade80`,
  warning `#f0b429`, destructive `#ff7a7d`. Nothing else is coloured.
- Selection is an accent-tinted row with a 2 px leading bar, not a near-white fill. The current view
  selects a tab with `bg-primary`, which in the dark theme is `#e5e5e5` — the brightest object on the
  page is a control.
- Post tags carry meaning: `blocker` → warning, `claim` → accent, `finding`/`perf` → neutral,
  `baseline` → outlined and uncoloured.
- Measured contrast (WCAG 2.1): meta 7.17, body 12.45, accent 7.46, success 10.38, warning 9.71,
  destructive 7.18. The previous footer grey measured 3.94 and is replaced.

## 5. Implementation touchpoints

| Change | File |
| --- | --- |
| two-pane shell, rail, summary strip, tab control | `orca/src/renderer/src/components/runs/RunsPage.tsx` |
| trial row board facts, badge from `peerStatus.board.enabled` | `PeerTrialsSection.tsx`, `PeerTrialPanel.tsx` |
| state matrix, post rows, audit entry | `RunBoardPanel.tsx` |
| new presentational pieces | `RunsBoardSummary.tsx`, `RunsNotice.tsx`, `RunsEmpty.tsx` (reuse `ui/card`, `ui/badge`, `ui/separator`) |
| tests | `RunsPage.test.tsx`, `RunBoardPanel.test.tsx` — add one assertion per state, keep every existing hook |

Constraints:

- Every `data-*` hook the suites select on stays: `data-runs-catalogue`, `data-runs-detail`,
  `data-runs-trials-refresh`, `data-runs-trials-failed`, `data-runs-trials-more`,
  `data-runs-empty-trials`, `data-peer-trial-source`, `data-run-board-panel`,
  `data-run-stop-unavailable`, `data-worker-dispatch`, `data-worker-liveness`.
- Tab semantics stay `role="tablist"` / `role="tab"` / `aria-selected`; row selection stays
  `aria-pressed` or `aria-current`, not a new custom widget.
- All copy goes through `translate()` with new `components.runs.*` keys; no literal strings.
- Colours come from theme tokens in both themes; a tone never hardcodes a hex value.
- No renderer-side cache of Board state and no status inference: every value is the last projection,
  with its observation time.

## 6. Verification plan

1. Unit: the state matrix, one test per row, asserting panel choice and that the failure channel is
   never used for `board_disabled`.
2. Unit: rail chips stay `—` for Runs that were never inspected, and `0` only after a successful
   read of an enabled Board.
3. E2E: extend `orca/tests/e2e/peer-composer-runs-board-ui.spec.ts` with a fixture whose synthetic
   member actually posts two messages and reads one, so the captured evidence shows a populated
   Board instead of only `board_disabled`. Evidence must go through the shared capture helper
   (`captureEvidence`, `ORCA_CAPTURE_EVIDENCE=1`), per
   [e2e evidence](../../docs/testing/e2e-evidence.md).
4. Contrast: keep the measured table above in the test or the doc; a palette change re-measures.

## 7. Gaps this design does not close

1. **No content production.** The runner hands every member the same `task.prompt`
   (`swarm/peer_swarm/controller.py:422`) and never mentions the Board, so `boardEnabled: true` still
   yields zero posts unless the deployment's own prompt tells members to use
   `orca orchestration board-post` / `board-list` with their dispatch handle. A UI redesign cannot
   fix that; the protocol injection is a separate change with its own tests.
2. **No cross-Run Board view.** `boardInspect` requires a run id, so a host-wide message feed would
   be N reads. Out of scope until the contract changes.
3. **Read-ratio denominator.** The ratio needs a fixed admitted roster; when it is unknown the view
   shows `N/A`, not `0/0`.
4. **Board OFF is not isolation.** The disabled panel says so explicitly, because §5.1 of the Board
   design lists mailbox, source-control objects, shared home and evaluator results as separate
   channels that this view does not audit.
