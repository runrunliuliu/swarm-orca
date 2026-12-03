# Peer launch and the minimum Runs / Workers / Board view (D6, issue #141)

> **Status:** implemented and tested at the **D** level (deterministic component/unit tests) plus one
> **I**-level headless run that goes through the real renderer, IPC, runtime, orchestration database,
> `orchestration.peerLaunch` and a supervised scheduler process. That scheduler is a **stub**, not
> `swarm/peer_runner.py`, so no Worker, Run, controller terminal, model call or spend was involved.
> **L** (a real trial with real Agents) is `NOT_RUN`. Nothing here authorizes a deployment, a restart,
> a real trial, model budget or a merge.

Scope: the renderer surfaces only — `orca/src/renderer/src/components/runs/`, the composer's Peer
mode (`components/new-workspace/NewWorkspaceComposerPeerSection.tsx`), the settings entry, and the
shared plan/profile composition (`orca/src/shared/peer-trial-compose.ts`,
`peer-trial-launch-profile.ts`). The frozen contracts it consumes are
[the design](../../../swarm/docs/design/peer-swarm-board.md) §3.5/§4 and
[M0 §8](../../../swarm/docs/design/peer-swarm-m0-decisions.md); the bridge's own reference is
[strict-coordinator.md](strict-coordinator.md#native-peer-trial-bridge-orchestrationpeerv1).

## 1. Where the entry points are

| Surface | What it does | Where it is stored |
| --- | --- | --- |
| Settings → Orchestration → **Peer trial launch profile** | Holds the `peer-trial-launch-profile-v1` document (JSON text) — the approved configuration a launch may draw on. Validated as you type; invalid input cannot be saved. | `settings.peerLaunchProfile` (renderer-writable only) |
| New workspace composer → **Peer Swarm** | The four per-launch choices, the resolved trial, the confirm step and the launch itself. | Nothing; the mode is not a saved default |
| Sidebar → **Runs** | The launch receipts this device recorded, each trial's live projection, the host's Run catalogue, and per-Run Workers/Board tabs. | `settings.peerLaunchReceipts` (bounded, deduplicated) |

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

### Duplicate clicks

The idempotency key is derived from the plan hash plus both directories, so the same choices always
produce the same request: a repeated click (or a retry after a lost response) replays one launch with
`effectsApplied: false` and the original `launchId`. A *different* population shape is a different
plan, and the bridge answers `peer_launch_exists` while that plan's launch has not been stopped.

## 3. The Runs view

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
| I | `orca/tests/e2e/peer-composer-runs-board-ui.spec.ts` (headless Electron, real IPC/runtime/database) | Composer → confirm → real `peerLaunch` → supervised stub scheduler → `peerStatus` projection → real `peerStop`; the Run catalogue is the host's own; a Run without Board configuration reads `board_disabled` |
| L | — | **NOT_RUN.** No real Runner, Worker, controller terminal, model call, Board post or evaluator |

The I run's scheduler is a `/bin/sh` stub that writes `journal.v1.jsonl` and exits on `SIGTERM`. It
proves wiring and the stop route; it does **not** prove scheduling, Run ownership, Worker lifecycle
or Board interaction, which remain D4/N2/A1 evidence.

## 6. Known gaps

1. **No launch listing RPC.** `peerStatus` needs a `launchId` and no `peerList` exists, so the trial
   chips come from the receipts this device recorded. A trial launched from the CLI on the same host
   is not shown here until a listing projection exists.
2. **No trial→Run attribution.** The catalogue is the host's Runs, not the trial's (see §3).
3. **Usage is not shown.** Provider/native usage with source and observation time is D7/M5 work; a
   missing counter must not become `0`, so the minimum view omits the field rather than guessing.
4. **No Board content in the I run.** With no Worker there is no post; the Board tab's populated path
   is covered by component tests (D) only.
5. **Settings hold the profile.** A deployment cannot install it through `orca settings update`
   (renderer-only field, for the same reason as the Swarm launch terms). A reviewed CLI route is
   separate work.
6. **The absolute deadline is the profile's.** A trial cannot extend it from the UI, and a time limit
   longer than it is cut off by it (stated in the panel, not blocked).

Captures: `swarm/docs/design/assets/peer-swarm-launch-entry-ui.png`,
`peer-swarm-runs-trial-ui.png` and `peer-swarm-board-ui.png` are real captures from that I run (the
spec writes them to `pr-evidence/issue-141-peer-composer-runs-board-ui/` when run with
`ORCA_CAPTURE_EVIDENCE=1`; that directory is local evidence and is not committed), not concept
sketches. The Overview capture remains deferred to D7/M5.
