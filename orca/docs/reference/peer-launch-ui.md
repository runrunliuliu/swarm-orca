# Peer launch, the Runs view and the full Overview (D6 #141, D7 #142)

> **Status:** the minimum surfaces (D6) and the full Overview (D7) are implemented and tested at the
> **D** level (deterministic component/unit tests) plus one **I**-level headless run that goes through
> the real renderer, IPC, runtime, orchestration database, `orchestration.peerLaunch` and a supervised
> scheduler process. That scheduler is a **stub**, not `swarm/peer_runner.py`, so no Worker, Run,
> controller terminal, model call or spend was involved, and the Overview's projection files in that run
> are stub fixtures rather than Runner output. **L** (a real trial with real Agents) is `NOT_RUN`.
> Nothing here authorizes a deployment, a restart, a real trial, model budget or a merge.

Scope: the renderer surfaces only — `orca/src/renderer/src/components/runs/` (including the D7
`PeerOverviewPanel`), the composer's Peer mode
(`components/new-workspace/NewWorkspaceComposerPeerSection.tsx`), the settings entry, the shared
plan/profile composition (`orca/src/shared/peer-trial-compose.ts`,
`peer-trial-launch-profile.ts`), and the bridge-side projection reader
(`src/main/runtime/rpc/methods/orchestration/peer/peer-overview-projection.ts`). The frozen contracts it consumes are
[the design](../../../swarm/docs/design/peer-swarm-board.md) §3.5/§4 and
[M0 §8](../../../swarm/docs/design/peer-swarm-m0-decisions.md); the bridge's own reference is
[strict-coordinator.md](strict-coordinator.md#native-peer-trial-bridge-orchestrationpeerv1).

## 1. Where the entry points are

| Surface | What it does | Where it is stored |
| --- | --- | --- |
| Settings → **Peer Swarm** | Shows the execution host's Peer policy (read-only) with a re-check. Under the collapsed *Import an old Peer trial document*: the `peer-trial-launch-profile-v1` document (JSON text), validated as you type, so invalid input cannot be saved or imported. | `settings.peerLaunchProfile` (renderer-writable only) |
| New workspace composer → **Peer Swarm** | The four per-launch choices, the resolved trial, the confirm step and the launch itself. | Nothing; the mode is not a saved default |
| Sidebar → **Runs** | The Peer trials the execution host recorded (merged with this device's receipts), each trial's live projection, the host's Run catalogue, and per-Run Workers/Board tabs. | `orchestration.peerList` (host) plus `settings.peerLaunchReceipts` (this device, bounded and deduplicated) |

Why the profile is a document in settings rather than a path: reading an arbitrary host file is not
an authorized renderer capability (`fs:readFile` only reaches registered roots) and a paired runtime
has no arbitrary-path read at all, so a path field would either fail outside a workspace or need new
native authority that this issue may not add. The document is plain data; **every path inside it is
validated on the execution host** by the bridge, which stays the authority. The repository ships no
profile, no default path and no grant reference.

## 2. The composer's Peer mode

Two deliberate actions, in this order:

1. **Review Peer trial** — validates the saved profile and the fields, then shows the resolved trial.
2. **Launch trial** — the only action that calls `orchestration.peerLaunch`.

| Field | Meaning | Rule |
| --- | --- | --- |
| Peers | Team size (Board ON) or independent population (Board OFF) | Integer, `1..profile.peers.max` (the profile's own approval bound, ≤ 32) |
| Shared Board | ON: one team Run. OFF: one Run per independent peer | ON requires `peers.teamGrantRef`; OFF requires one independent grant per peer |
| Trial `max_workers` | Cap across every agent this trial starts | `1..peers`; Board ON requires **exactly** `peers` because a team is admitted as a whole |
| Time limit | Per-Worker execution allowance, in minutes | `1..plan.maxWorkerDurationMs/60000` |

Fixed by the profile and never editable here: task prompt and its hash, runtime pin, baseline SHAs,
grant references, budget, selection rule, the **absolute** trial deadline, and the pinned
authorization files.

The resolved summary is the design's two shapes, plus the controller count shown separately:

```text
4 peers · Board ON · 1 Run · 4 worktrees · Workers ≤ 4 · 1 controller(s)
4 independent peers · Board OFF · 4 Runs · 4 worktrees · Workers ≤ 2 · 4 controller(s) at once
```

Defaults are form values, not a cost authorization. The panel says so, and the budget/deadline it
shows come from the profile.

### Blocked states (nothing is created)

Blocks happen *before* a worktree, a terminal or a plan file exists, and the composer never falls
back to a Coordinator prompt or a single agent:

| State | Code | Shown as |
| --- | --- | --- |
| No profile saved | `profile_not_configured` | "No Peer launch profile is saved…" |
| Profile is not JSON / wrong schema / bad field | `profile_invalid` | The first field issues, with paths |
| A field breaks a plan rule (e.g. Board ON with `max_workers < peers`) | `selection_invalid` | The rule that failed |
| Host lacks `orchestration.peer.v1`, `orchestration.controller-launch.v1`, or (Board ON) `orchestration.board.v1` | `capability_missing` | The missing capability names |
| The profile's absolute deadline has passed | `selection_invalid` | The deadline it names |

A native refusal is passed through by its own code (`peer_plan_hash_mismatch`,
`peer_controller_unsupported`, `peer_launch_exists`, …); the composer never rewrites one refusal into
another.

### Host states before the form (task-scoped compose)

The Peer mode asks the execution host for `orchestration.peerComposeOptions` first. The host's own
configuration is reported there, and it is shown **before** the form, not only when Review fails:

| Host answer | Gap code | Shown as |
| --- | --- | --- |
| No readable policy | `policy_unconfigured` | The execution host's default path under `~/.config/swarm/` or the path set by `PEER_COMPOSE_HOST_POLICY`, with the read error |
| The file's bytes are not JSON | `policy_invalid` | The path whose bytes are not JSON |
| The file fails the schema | `policy_invalid`, one per rejected entry | Each field path the schema refused |
| The pinned scheduler still speaks `inputSchema: 1` | `scheduler_handoff_unsupported` | The pinned schema and the `2` the task-level launch needs; compose never falls back to an environment variable |
| The host has no controller-launch role | `capability_missing` | The missing capability |

A host with no policy, or without the capability matrix every draft needs, is `blocked`: no draft of
any shape could launch there, so the host-gap panel replaces the form instead of the form rendering
two empty selects. A usable policy that still reports a gap keeps the form and shows the same panel
above it, so the gap is not something a human discovers by filling the form in.

Host gaps and review gaps are separate surfaces: the first answers "is this host configured", the
second answers "may this reviewed draft launch". Empty and single-entry approved lists are stated as
such — a policy that approves no preset or no repo renders words instead of a select with no options,
and a single approved repo is shown as its id rather than a one-option picker. Without a preset the
numeric bounds are not rendered at all, because the form's own defaults would otherwise read as
numbers the host had approved.

### Duplicate clicks

The idempotency key is derived from the plan hash plus both directories, so the same choices always
produce the same request: a repeated click (or a retry after a lost response) replays one launch with
`effectsApplied: false` and the original `launchId`. A *different* population shape is a different
plan, and the bridge answers `peer_launch_exists` while that plan's launch has not been stopped.

## 3. The Runs view

### Trial list

Two authorities, merged by `launchId` and shown newest first (the local receipt wins a duplicate
because it also knows the two directories this device approved):

- `orchestration.peerList` — every launch this execution host recorded, whichever client started it.
  Read-only, newest first and paged; a row carries the launch id, plan hash, trial id, launch record
  state, the frozen plan counts, Board/evaluator configuration and two times. It deliberately carries
  no working/archive/state directory, scheduler argv or authorization ref — the list is a catalogue,
  not a disclosure. The page reads the first page on mount, re-reads every 15 s, offers **Refresh**,
  and continues with **Load more trials** (`nextCursor`); a failed read keeps the last page and the
  local receipts and says they may be stale.
- `settings.peerLaunchReceipts` — what this device asked for. It is no longer the only source, so a
  trial started with `orca orchestration peer-launch`, or from another client paired to the same host,
  appears without a local receipt.

The row's `state` is the host's launch record, not the trial's live state: the header and Overview
below it are still read from `peerStatus`.

### Trial header

Read from `orchestration.peerStatus` (polled while the page is open): the trial label and tone come
from the Runner journal's state, and the three authorities are shown separately with their source and
observation time — bridge launch record, observed scheduler process, Runner journal. Consequences the
UI keeps:

- a dead scheduler is **not** a finished trial (`scheduler exited` is called out);
- an accepted stop is **not** quiescence: the label stays `Stop requested · …` until the journal says
  otherwise;
- a missing journal is `Unknown`, never `0` and never `Archived`;
- a failed `peerStatus` read keeps the last projection and marks it stale ("a lost connection is not
  a state").

Counts (peers, Runs, worktrees, worker limit, controller limit/capacity) come from the recorded plan,
and a field the plan did not carry renders `unknown`, not `0`.

**Stop trial** asks for a reason, then calls `orchestration.peerStop`. It stops the *trial* through
its supervised scheduler and never impersonates a Run owner. Per-Run stop is deliberately **not**
offered: that authority belongs to the Run's controller, and the audited fallback
(`orchestration.operatorStop`) is an operator action needing a Dispatch id, an actor and a reason.

### Run catalogue

`orchestration.runList`, paged. **The catalogue is not filtered by trial**: the bridge projects
counts, not the Run ids a trial created, and `runList` carries no attribution. Deriving one from
timestamps or objective text would be the renderer-side inference the design forbids, so the page
states the gap instead.

### Workers tab

`orchestration.workerList` (paginated). Each row shows the durable Dispatch and the fleet
projection's own facts: `liveness.verdict` (`live` / `unverifiable` / `exited`), stage activity,
outcome, and the canonical agent-state glyph for those facts. Nothing here caches or derives status,
and an exited Worker with no outcome is `unverifiable`, never `done`. A failed read keeps the rows and
marks them stale. A terminal link appears only when the row carries a handle.

### Board tab

`orchestration.boardInspect` — the observer path. It appends **no** access row and stores no receipt,
so a human reading the Board can never be counted as a Worker read, nor consume the bounded mutation
ledger.

- Metadata pages only; a body is fetched when a post is opened.
- Post bodies are untrusted text: HTML is sanitized, links are restricted to `http`/`https`/`mailto`,
  and a remote image is **never fetched** — it renders as a labelled placeholder with its origin.
  Nothing executes, applies a diff or downloads a file.
- Tag/author filters bind to the cursor; a filter change starts a new traversal and `Load more`
  follows `nextSince`.
- Worker-access audit rows are paged on demand, and the panel repeats that opening it creates none.
- States are distinct, not merged: `board_disabled` ("no Board sharing — not an empty Board"),
  empty, `board_snapshot_stale`, `board_quota_exceeded`, `board_member_revoked`,
  `board_observer_required`, capability missing, and a read failure (last page kept, marked stale).
- `orchestration.board.updated` is treated as an invalidation hint: the panel re-reads the
  authoritative projection, so a missed event or a reconnect cannot lose posts.

### Overview (D7, §3.5C)

Rendered under the trial header from the **same** `peerStatus` poll (one projection per trial, two
panels — they cannot disagree). Three regions:

| Region | Read from | States it must keep distinct |
| --- | --- | --- |
| Worker cards | `overview.members` (`members.v1.json`) + native `orchestration.workerList` joined on `dispatchId` | dispatched / stopped / failed / unverifiable / not-started-yet; `diff: null` is "diff not read", a clean tree is `0 files`; usage shows `tokens not reported · coverage unknown · pre-release`, never `0`; per-member gaps in words (`worker_stop_unproven` = "may still be alive") |
| Live activity | `overview.activity` — a bounded tail (50) of the Runner journal | no journal → no rail + gap; a truncated tail says how many records exist; newest first; no terminal text is read or rendered |
| Evaluation | `overview.evaluation` (`evaluation.v1.json`, only when the plan declares an evaluator) | `configured: false` → the section is hidden; configured but absent → "no evaluation projection written yet"; no finished public score → nothing is plotted; one point → "a single point is not a trend"; `hidden.recorded` → a notice, never the scores |

The best-candidate strip shows the projection's decision (`frozen selection` when one was frozen,
otherwise `declared rule`) — the renderer never applies the rule itself. The score plot is a coordinate
projection of `finishedAt` × public `score`; eligible points are filled, late/invalid ones muted, and the
caption names which direction is better. A terminal quick-jump appears only when the native fleet row
names a handle: the panel does not invent a target and does not route to the controller terminal.

## 4. Capabilities and failure behaviour

The composer reads `status.get` from the target host before submitting and refuses by name when
`orchestration.peer.v1`, `orchestration.controller-launch.v1` or (Board ON) `orchestration.board.v1`
is not advertised. The bridge still decides; this check only turns a late refusal into a named,
pre-effect one. An unreachable host reports the missing capability rather than passing the gate.

## 5. Evidence

| Level | Test | What it proves |
| --- | --- | --- |
| D | `orca/src/shared/peer-trial-launch-profile.test.ts` | The profile document's closed schema, absolute paths, pinned-ref shape, deadline offset |
| D | `orca/src/shared/peer-trial-compose.test.ts` | Plan composition, Board ON/OFF member shape, the `max_workers` rules, determinism, and that the renderer's plan hash equals the main process's |
| D | `orca/src/renderer/src/lib/peer-launch-client.test.ts` | Parsing without host access, the capability gate, request shape, deterministic idempotency key, refusal pass-through, stop reason and key |
| D | `orca/src/renderer/src/lib/peer-runs-projection.test.ts` | Phase/tone mapping, "dead scheduler is not finished", "accepted stop is not quiescent", Worker glyph rules, Board refusal states, unknown-not-zero |
| D | `orca/src/renderer/src/components/runs/*.test.tsx`, `components/new-workspace/NewWorkspaceComposerPeerSection.test.tsx`, `hooks/use-peer-launch-composer.test.tsx` | The rendered confirm step, the resolve/launch split, receipts, stale/refusal/unknown panels, Board body sanitization and no remote image, audit-on-demand, stop flow |
| D | `orca/src/renderer/src/components/runs/PeerOverviewPanel.test.tsx`, `lib/peer-overview-projection.test.ts`, `lib/peer-trial-entries.test.ts`, `src/main/runtime/rpc/methods/orchestration/peer/peer-methods.test.ts`, `peer/peer-list.test.ts`, `peer/peer-list.integration.test.ts`, `orca/src/cli/handlers/orchestration/peer-cli.test.ts` | The Overview's rendered states (unknown-not-zero, absent-not-empty, ineligible-not-hidden, stale-not-exited), the display projections, the host-list/local-receipt merge and dedupe, and the bridge's projection reader plus `peerList` (paging, newest-first, empty, damaged cursor, no host path or credential), its real registered-dispatcher wiring against a host record with no local receipt, and its CLI surface |
| I | `orca/tests/e2e/peer-composer-runs-board-ui.spec.ts` (headless Electron, real IPC/runtime/database) | Composer → confirm → real `peerLaunch` → supervised stub scheduler → `peerStatus` projection (trial header **and** Overview: member cards, activity rail, evaluator records and plot) → real `peerStop`; the Run catalogue is the host's own; a Run without Board configuration reads `board_disabled` |
| L | — | **NOT_RUN.** No real Runner, Worker, controller terminal, model call, Board post or evaluator |

The I run's scheduler is a `/bin/sh` stub that writes `journal.v1.jsonl` and exits on `SIGTERM`. It
proves wiring and the stop route; it does **not** prove scheduling, Run ownership, Worker lifecycle
or Board interaction, which remain D4/N2/A1 evidence.

## 6. Known gaps

1. **No trial→Run attribution.** The catalogue is the host's Runs, not the trial's (see §3).
2. **Usage coverage, not tokens.** The Overview shows what the capture records (`coverage`, `final:
   false`, tokens when a record carries a number); `worker_usage_preserve` today records coverage only,
   so a token total is still `not reported`. A missing counter is never rendered as `0`.
3. **No Board content in the I run.** With no Worker there is no post; the Board tab's populated path
   is covered by component tests (D) only.
4. **Settings hold the profile.** A deployment cannot install it through `orca settings update`
   (renderer-only field, for the same reason as the Swarm launch terms). A reviewed CLI route is
   separate work.
5. **The absolute deadline is the profile's.** A trial cannot extend it from the UI, and a time limit
   longer than it is cut off by it (stated in the panel, not blocked).
6. **The Overview's member/evaluator projections are Runner-written.** In the I run the stub scheduler
   writes both files, so the diff and score values there are fixtures. Real values require the Python
   Runner (D4) with an evaluator handle configured; `evaluation.v1.json` requires that deployment to
   supply `PEER_TRIAL_EVALUATOR_ROOT`/`_CONFIG`, otherwise the section reports the gap.
7. **The Overview is trial-scoped.** It renders the planned members of the selected launch; the Run
   catalogue below it is still the host's Runs and remains unattributed (gap 1), so a Run's membership
   is read from the member rows' `runId`, not from the catalogue.

Captures: `swarm/docs/design/assets/peer-swarm-launch-entry-ui.png`,
`peer-swarm-runs-trial-ui.png`, `peer-swarm-runtime-overview-ui.png` (D7: the Overview, replacing the
deferred sketch) and `peer-swarm-board-ui.png` are real captures from that I run (the
spec writes them to `pr-evidence/issue-141-peer-composer-runs-board-ui/` when run with
`ORCA_CAPTURE_EVIDENCE=1`; that directory is local evidence and is not committed), not concept
sketches.

The stub's journal writer previously escaped its own newline (`\n` inside the format string), which
put every state on one physical line and made the bridge report `unknown`; D7 fixes the fixture, so the
I run now reaches `data-peer-trial-tone="live"` and the Overview projection. Report that correction as a
fixture fix, not as extra product behaviour.
