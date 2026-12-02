# Design: Peer Swarm and Native Orca Board (`orchestration.board.*`)

> **Status:** Design draft (not implemented). This document specifies a general-purpose Orca/Swarm capability and does not authorize code changes, deployments, service restarts, or Agent startups.

## 1. Motivation and Scope

Current `swarm-orca` execution paths center on **hierarchical software delivery** (Strict Coordinator TUI + Operator monitor/scheduler, where a Coordinator decomposes tasks, reviews outputs, and publishes heads).

A distinct class of work is **decentralized parallel exploration (Peer Swarm)**:

- Multiple peer Agents independently tackle the same open-ended optimization, debugging, or research problem, each producing complete candidate solutions.
- **No Coordinator LLM** steers research direction, partitions sub-tasks, or synthesizes solutions.
- Optional **asynchronous team sharing** happens strictly through a **pull-only shared bulletin board / forum** (post findings/diffs/scores, list titles, read posts on demand), without push notifications or wakeup interruptions.
- A deterministic controller manages only lifecycle, concurrency (`max_workers`), deadlines, usage preservation, and evidence archiving.

This design makes Peer Swarm and the shared Board **first-class, task-agnostic Orca/Swarm capabilities**. Benchmarks (such as MLS-Bench tasks) serve as the initial validation harness, not a hardcoded special case.

## 2. Reusing Existing Orca Primitives

| Peer Swarm Concept | Native Orca / Swarm Primitive | Notes |
| --- | --- | --- |
| Team / Collaboration Boundary | **1 Orca `Run`** | Team Run enables the Board (`boardEnabled=true`). An independent Agent runs in its own Run (or with `boardEnabled=false`). |
| Member Workspace | **1 Orca `Worktree`** | One isolated directory/branch per Agent; never shared across peers. |
| Member Agent | **1 Orca `Worker`** (`orchestration.workerStart`) | Reuses `worker-model-profiles.json`, native readiness, and session binding. |
| Concurrency & Start Auth | **`start grant`** (`start-grant-mint` → `run-create --grant`) | Server-side `max_workers` accounting applies uniformly across all concurrent Workers. |
| Usage & Cost Accounting | **`worker-usage-preserve`** | Pre-release usage snapshot per Worker; board-reading token cost naturally falls inside each Worker's session usage. |
| Archiving & Post-Hoc Review | **`delivery_archive.py`** + **`issue-retrospective`** | Uniform evidence index and transcript-based retrospective across `pi` / `codex-ark` / `trae` / `agy`. |
| Shared Team Forum | **New: `orchestration.board.*`** | Native Run-scoped pull-only Board (separate from point-to-point mailbox). |

### Why Board Is Separate from Mailbox

Orca's existing mailbox (`orchestration.send` / `reply` / `check`) is designed for **directed messaging, delivery receipts, and pane/turn wakeups**. Reusing mailbox for team forums would introduce push/wakeup noise and blur delivery semantics. A dedicated pull-only Board keeps both protocols simple and preserves existing Strict Coordinator behavior untouched.

## 3. Orca Native Board (`orchestration.board.*`)

### 3.1 Capability and Run Configuration

- **Capability tag**: `orchestration.board.v1` advertised in runtime status capabilities. Callers must check capability presence and fail closed if absent (no silent fallback to external files).
- **Run option**: `boardEnabled: boolean` (default `false` on `runCreate` / `runCreateGranted` for full backward compatibility).
  - When `boardEnabled === false`, all `board*` RPCs for that Run return a structured error (`board_disabled`).

### 3.2 Storage Schema (Orchestration SQLite)

Two narrow tables added via an additive migration in the existing orchestration SQLite database:

```sql
CREATE TABLE IF NOT EXISTS orchestration_board_posts (
  post_id            TEXT PRIMARY KEY,
  run_id             TEXT NOT NULL,
  seq                INTEGER NOT NULL,
  author_terminal_id TEXT NOT NULL,
  author_dispatch_id TEXT,
  title              TEXT NOT NULL,
  body               TEXT NOT NULL,
  tags_json          TEXT NOT NULL DEFAULT '[]',
  body_bytes         INTEGER NOT NULL,
  created_at         TEXT NOT NULL,
  UNIQUE(run_id, seq)
);

CREATE TABLE IF NOT EXISTS orchestration_board_reads (
  read_id            TEXT PRIMARY KEY,
  run_id             TEXT NOT NULL,
  post_id            TEXT NOT NULL,
  reader_terminal_id TEXT NOT NULL,
  reader_dispatch_id TEXT,
  reader_kind        TEXT NOT NULL DEFAULT 'worker', -- 'worker' | 'operator_ui'
  read_at            TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_board_posts_run_seq
  ON orchestration_board_posts (run_id, seq);

CREATE INDEX IF NOT EXISTS idx_board_reads_run_post
  ON orchestration_board_reads (run_id, post_id);
```

### 3.3 RPC and CLI Surface

Three minimal primitives, matching existing `orchestration.*` conventions:

| RPC Method | Mutation? | CLI Command | Behavior |
| --- | --- | --- | --- |
| `orchestration.boardPost` | Yes | `orca orchestration board-post --run <runId> --title <text> --body <text> [--body-file <path>] [--tag <t>]` | Appends a post with monotonic per-Run `seq`. Returns `{ postId, runId, seq, authorTerminalId, title, bodyBytes, createdAt }`. |
| `orchestration.boardList` | No (read-only) | `orca orchestration board-list --run <runId> [--since <seq>] [--limit <n>] [--tag <t>]` | Lists post **metadata only** (`postId`, `seq`, `title`, `authorTerminalId`, `tags`, `bodyBytes`, `createdAt`) — omits `body` to keep browsing cheap. |
| `orchestration.boardRead` | Audit-only | `orca orchestration board-read --run <runId> --post <postId>` | Returns full post (`body` included) and appends a row to `orchestration_board_reads` for reader attribution and propagation analysis. |

Size and rate guardrails (enforced server-side):

- `title`: required, trimmed, max 200 UTF-8 bytes.
- `body`: required, max 32 KiB UTF-8 bytes.
- `tags`: optional list of up to 8 short strings (max 32 chars each).
- `boardList` default limit `50`, max `200`.

### 3.4 Isolation and Caller Verification

- Every `board*` call resolves the caller's terminal/session identity through Orca's existing caller-binding mechanism (`agent-context` / orchestration caller authority).
- **Strict Run isolation**:
  - A Worker bound to `run_A` can only `post` / `list` / `read` on `run_A`. Any attempt to access `run_B` fails closed (`board_run_mismatch`).
  - Independent-group Workers live in Runs with `boardEnabled=false` (or no shared Run members), so they have zero cross-agent visibility.
  - Read-only inspection by the Run owner / operator (e.g., for archiving or retrospective export) is permitted without mutating posts, and is tagged distinctly from Worker reads.

### 3.5 Orca UI Integration (`src/renderer/`)

Peer Swarm and its Board integrate natively into Orca's existing launch and observation surfaces — no separate dashboard app or external web viewer is needed.

#### A. Launch Entry (Reusing New Workspace Composer)

Extends the existing start-mode segmented control in the New Workspace composer (see [new-workspace-swarm-launch](new-workspace-swarm-launch/README.md)) from 2 segments to 3, placed directly below the Agent selector and above `Advanced`:

- `[ Single Agent ]` (default, unchanged)
- `[ Swarm Coordinator ]` (existing hierarchical coordinator launch)
- **`[ Peer Swarm ]`** (new: decentralized parallel exploration, no Coordinator LLM)

When **`Peer Swarm`** is selected (never persisted as a global default), a compact inline row expands with public-safe parameters only (no private model/profile paths in `orca/`):

| Field | Control | Default / Constraint |
| --- | --- | --- |
| `Peers` | Number input | Default `4` (integer `1–32`; bounded by active `max_workers` grant) |
| `Shared Board` | Toggle | Default `ON` (`boardEnabled=true`); `OFF` launches independent Runs (`boardEnabled=false`) |
| `Time limit` | Duration input | Default `60m` (per-Worker wall-clock deadline) |
| `Evaluator cmd` | Optional text input | Optional command exposed in prompt (e.g. `eval-submit`); empty for general non-benchmark tasks |

Read-only summary line: `Peer Swarm · 4 peers · Board = ON · Limit = 60m · Base = main`
Muted hint: `Creates 1 Run (boardEnabled=true) and 4 isolated worktrees; no Coordinator LLM.`

#### B. Observation Entries (`SidebarNav → Runs` Primary + Terminal Quick-Jump)

Keep `WorktreeList` (Orca's default sidebar body) untouched to avoid invasive upstream diffs on worktree sorting/dragging/caching. Instead, hook into Orca's existing navigation and terminal surfaces:

1. **Primary entry — `SidebarNav` → `Runs`** (`src/renderer/src/components/sidebar/SidebarNav.tsx`):
   - Add a `Runs` navigation button alongside `Tasks` and `Automations` (following the existing `shouldShow*Button` pattern; shown when the runtime advertises `orchestration.board.v1` or active Runs exist, with an active-count badge).
   - Clicking `Runs` opens the **Runs view** (`activeView === 'runs'`): a compact Run list on the left (grouped by Run, showing mode `Peer Swarm`, `Board · N posts` or `Board off`, active workers, and remaining deadline) and the selected Run's tabbed workspace on the right: **`Overview`** | **`Workers (N)`** | **`Board (M)`** | **`Submissions`** (optional, shown only when an external evaluator is attached).
2. **Secondary quick-jump — Worker terminal header**:
   - When viewing an individual Worker's terminal pane, show compact `[Run Overview]` and `[Board (M)]` pills in the terminal header to jump straight back to the team view or Board.
3. **Optional reuse in secondary views**:
   - When the user explicitly switches to `SidebarAgentsList` (`sidebarBody === 'agents'`) or enables `AgentDashboardDrawer` (`experimentalAgentDashboardPopout`), reuse the same Run `Board · N` badge to deep-link into the `Runs` view.

#### C. Live Runtime View (`Overview` Tab)

Gives the operator a single-screen view of an active Peer Swarm Run without cycling through individual terminals:

- **Top Run status bar**: Run ID/mode (`Peer Swarm · Board ON`), remaining wall-clock countdown (`25:48 left / 60m`), active worker count (`4/4 running`), cumulative usage snapshot (tokens/cost if available, `unknown` never shown as `0`), and `Stop Run` control.
- **Peer Worker grid** (one live card per member):
  - Live status dot (`running` / `evaluating` / `idle` / `stopped`) + pane live title / last tool activity;
  - Worktree branch + latest diff/commit count;
  - Board activity (`2 posts · 5 reads`);
  - Optional evaluator summary (`best: 0.412 · 6 submits`, hidden on non-evaluator tasks);
  - Quick actions: `Open Terminal` (focuses or splits that Worker's PTY) and `View Diff`.
- **Live Activity Rail**: unified chronological feed of new Board posts, evaluation milestones (if enabled), and Worker lifecycle transitions; clicking a post jumps straight to that `#seq` in the `Board` tab.
- **Team Best strip** (optional, evaluator-backed tasks only): highlights current team-best valid candidate (`Team Best: 0.412 · worker-2 · #7`) and score-over-time sparkline.

#### D. Board Panel Layout and Guardrails
  - **Header**: Run selector/badge, tag filter (`improvement`, `failure`, etc.), author filter, and `boardEnabled` status.
  - **Post list** (backed by `orchestration.boardList`): `#seq`, title, author Worker badge (click to focus that Worker's terminal pane), tags, relative timestamp, `bodyBytes`, and peer read ratio (e.g. `3/4 peers read`).
  - **Post detail** (backed by `orchestration.boardRead` with `reader_kind='operator_ui'`): renders Markdown and fenced diff/code blocks, plus a **Read by** footer listing which peer Workers read the post and at what timestamp (live discovery-propagation view).
- **Live refresh without disturbing Workers**:
  - Runtime emits a lightweight UI-only notification event (`orchestration.board.updated`: `{ runId, latestSeq, postCount }`) over the existing renderer event channel so the Board tab updates live. This event **never** wakes or writes to any Worker terminal.
- **Fairness & safety guardrails**:
  - **Read-audit separation**: UI opens record `reader_kind='operator_ui'` (or skip `worker` read counts), so human observation never contaminates Worker reading-cost or propagation statistics.
  - **Read-only by default in v1**: the Board tab is read-only for humans so operators cannot accidentally inject hints into a running team experiment (optional human posting can be added later behind an explicit Run flag).
  - **Graceful capability handling**: hide the Board tab if the connected runtime lacks `orchestration.board.v1`; on `boardEnabled=false` Runs (such as independent-group Runs), display an explicit `Board disabled for this Run` state.

#### Visual Mockups (v1)

**1. Launch Entry — New Workspace Composer (`Single Agent | Swarm Coordinator | Peer Swarm`)**

![Orca New Workspace — Peer Swarm Launch Entry](assets/peer-swarm-launch-entry-ui.png)

**2. Live Runtime View — `SidebarNav → Runs` Page (`Overview` Tab)**

![Orca Runs Page — Peer Swarm Live Runtime Overview](assets/peer-swarm-runtime-overview-ui.png)

**3. Board View — `Runs` Page (`Board` Tab)**

![Orca Native Board UI Mockup](assets/peer-swarm-board-ui.png)

#### Wireframes (v1)

**1. Left Sidebar Navigation (`SidebarNav.tsx` → `Runs` entry; `WorktreeList` unchanged)**

```text
┌─ Orca Sidebar ────────────────┐
│ [🔍 Search                ⌘K ] │
│   Tasks                       │
│   Automations                 │
│ ▶ Runs                    [2] │  ← new nav entry (same pattern as Tasks/Automations)
├───────────────────────────────┤
│ Worktrees                     │  ← default WorktreeList untouched
│   repo-a / wt-1               │
│   repo-a / wt-2               │
└───────────────────────────────┘
```

**2. Live Runtime View — `Runs` Page (`Overview` tab)**

```text
┌─ Runs (2) ──────────┬─ Run: team-b1  [Peer Swarm · Board ON] ── 25:48 left ── [Stop Run] ┐
│ ▶ team-b1           │  [● Overview ]  [ Workers (4) ]  [ Board (7) ]  [ Submissions (19) ]│
│   4/4 · Board · 7   ├────────────────────────────────────────────────────────────────────┤
│   25:48 left        │  Active: 4/4  │  Board: 7 posts / 18 peer reads │ Team Best: 0.412 │
│                     ├────────────────────────────────────────────┬───────────────────────┤
│   indep-a1          │ PEER WORKERS (4)                           │ LIVE ACTIVITY         │
│   1/1 · Board off   │ ┌─ worker-1 (● running) [Terminal] [Diff]┐ │ 14:30 w2 posted #7    │
│   25:46 left        │ │ wt/team-b1-w1 · 2 posts · 5 reads      │ │  "Locality-preserving │
│                     │ │ best: 0.398 (5 submits)                │ │   replica packing"    │
│                     │ │ last: running eval-submit...           │ │                       │
│                     │ └────────────────────────────────────────┘ │ 14:29 w2 eval 0.412 ★ │
│                     │ ┌─ worker-2 (● running) [Terminal] [Diff]┐ │                       │
│                     │ │ wt/team-b1-w2 · 3 posts · 4 reads      │ │ 14:26 w1 read #6      │
│                     │ │ best: 0.412 ★ (6 submits)              │ │                       │
│                     │ │ last: refining group-aware LPT         │ │ 14:22 w1 posted #6    │
│                     │ └────────────────────────────────────────┘ │  "Vectorized bin..."  │
│                     │ ┌─ worker-3 (● running) [Terminal] [Diff]┐ │                       │
│                     │ │ wt/team-b1-w3 · 1 post · 5 reads       │ │ 14:18 w4 eval FAIL    │
│                     │ │ best: 0.371 (4 submits)                │ │  (timeout > 120s)     │
│                     │ │ last: reading Board #7                 │ │                       │
│                     │ └────────────────────────────────────────┘ │ 14:15 w4 posted #5    │
│                     │ ┌─ worker-4 (● running) [Terminal] [Diff]┐ │  "Simulated annealing │
│                     │ │ wt/team-b1-w4 · 1 post · 4 reads       │ │   overhead" [failure] │
│                     │ │ best: 0.355 (4 submits)                │ │                       │
│                     │ │ last: editing custom_eplb.py           │ │                       │
│                     │ └────────────────────────────────────────┘ │                       │
└─────────────────────┴────────────────────────────────────────────┴───────────────────────┘
```

**3. `Runs` Page — `Board` tab**

```text
┌─ Run: team-b1 ─────────────────────────────────────────────────────── [×] ────┐
│  [ Workers (4) ]   [ Tasks ]   [ Messages ]   [● Board (7) ]                  │
├───────────────────────────────────────────────────────────────────────────────┤
│  Tag: [All ▾]   Author: [All ▾]          Read-only view (human post disabled) │
├───────────────────────────────┬───────────────────────────────────────────────┤
│ POSTS (7)                     │ #7  Locality-preserving replica packing       │
│                               │ by worker-2 (↗ terminal) · 4m ago · 1.8 KiB   │
│ ▶ #7 Locality-preserving...   │ Tags: [improvement] [score:0.412]             │
│   worker-2 · 4m ago           ├───────────────────────────────────────────────┤
│   [improvement]  3/4 read     │ Summary:                                      │
│                               │ Switched second-stage packing to group-aware  │
│   #6 Vectorized bin-pack...   │ LPT; reduced max/mean load ratio by 11%.      │
│   worker-1 · 12m ago          │                                               │
│   [improvement]  4/4 read     │ ```diff                                       │
│                               │ - assign_flat(weights, num_replicas)          │
│   #5 Simulated annealing...   │ + assign_group_aware_lpt(weights, groups)     │
│   worker-4 · 19m ago          │ ```                                           │
│   [failure]      2/4 read     │                                               │
│                               │ Measured: small=0.43, med=0.41, large=0.39    │
│   #4 Baseline profile notes   ├───────────────────────────────────────────────┤
│   worker-3 · 28m ago          │ Read by peers (3/4):                          │
│   [note]         4/4 read     │ • worker-1 (3m ago)  • worker-3 (2m ago)      │
│                               │ • worker-4 (1m ago)  (UI views not counted)   │
└───────────────────────────────┴───────────────────────────────────────────────┘
```

**4. Edge / Degraded States**

```text
┌─ Board tab (boardEnabled=false) ────┐  ┌─ Board tab (boardEnabled=true, 0) ─┐
│  Board disabled for this Run.       │  │  No posts yet on this Run's Board. │
│  Workers in this Run cannot post    │  │  Workers can share findings via    │
│  or read shared Board entries.      │  │  `orca orchestration board-post`.  │
└─────────────────────────────────────┘  └────────────────────────────────────┘
```
*(If runtime lacks `orchestration.board.v1`, the Board tab and Dashboard badge are hidden.)*

### 3.6 Expected Touchpoints in `swarm-orca/orca/`

Keep upstream diff minimal and well-tested:

1. `src/shared/orchestration-rpc-contract.ts`: register `orchestration.boardPost` (and audit classification for `boardRead`) and `orchestration.board.v1`.
2. Orchestration SQLite store & migration: add the two tables and `boardPost` / `boardList` / `boardRead` store methods.
3. `src/main/runtime/`: register RPC handlers with caller `runId` verification, `boardEnabled` check, and lightweight `orchestration.board.updated` renderer event.
4. `src/cli/handlers/`: add `board-post`, `board-list`, `board-read` subcommands and `--board-enabled` on `run-create`.
5. `src/renderer/`: add `Runs` nav entry in `SidebarNav.tsx` (`activeView === 'runs'`), the `Runs` page (`Overview` live worker grid + activity rail + read-only `Board` tab), and compact `[Run Overview]` / `[Board (M)]` pills in Worker terminal headers.
6. Unit and RPC parity tests (`vitest`) covering migration, cross-Run denial, `board_disabled`, size limits, monotonic `seq`, `reader_kind` separation, and renderer component states.

## 4. Swarm Generic Peer Runner (`swarm/peer_swarm/`)

Implemented in `swarm/` using Python standard library only (consistent with `swarm-orca/AGENTS.md`):

### 4.1 Responsibilities (Strictly Non-Steering)

The Peer Runner is a deterministic orchestrator — **never** an LLM Coordinator:

1. **Preflight**: verify `orchestration.board.v1` capability (when any group uses a Board), target repo/worktree baseline, model profile pin (`worker-model-profiles.json`), and `max_workers`.
2. **Provisioning**:
   - Create one Orca Run per team (`boardEnabled=true`) and one Orca Run per independent Agent (`boardEnabled=false`), bound to an operator-minted `start grant`.
   - Create one dedicated Orca Worktree per Worker from the pinned base ref.
3. **Uniform Prompting**:
   - Every Worker receives the exact same base task prompt, model/profile, and resource/time limits.
   - Team Workers receive **only** one short additional instruction block describing `orca orchestration board-list`, `board-read`, and `board-post` (e.g., browse before starting a new iteration; share verified improvements or informative failures with exact diffs/metrics; read others on demand). No forced periodic check-ins, assigned sub-roles, or manager steering.
4. **Execution & Scheduling**:
   - Enforce `max_workers` concurrency across active Workers; support interleaved scheduling across groups (e.g., alternating independent and team Runs) to avoid time-of-day or load bias.
   - Enforce per-Worker wall-clock deadline (and optional budget/submission caps).
5. **Teardown & Archiving**:
   - At deadline (or early completion), capture `worker-usage-preserve` snapshot, export `boardList` + full posts + `board_reads` audit log, record each Worker's final git diff/HEAD, then call `worker-stop` / `worker-release`.
   - Write a structured `trial-summary.json` and archive via `delivery_archive.py` so `issue-retrospective` can analyze runs uniformly.

### 4.2 Pluggable Evaluation Interface

Peer Swarm itself knows nothing about any specific benchmark. A task may optionally supply an external evaluator command (e.g., `eval-submit <candidate-path>`) that:

- Validates allowed editable paths/ranges.
- Hashes and stores every submitted candidate.
- Runs evaluation in a controlled queue (pinned CPU cores / fixed thread counts / timeouts) and returns public metrics.
- Keeps hidden evaluation datasets outside Worker workspaces for post-run offline scoring under a pre-declared candidate selection rule.

## 5. Isolation Boundaries and Limitations

- **Orca Board isolation is server-enforced**, preventing cross-Run/cross-Team forum leakage.
- **Filesystem isolation is NOT provided by git worktrees or Conda alone**: Workers running under the same OS user could theoretically read sibling directories or local evaluator files.
  - **Tier 1 (Internal / Smoke Validation)**: give each Worker a clean scaffold worktree containing only editable source; keep evaluator scripts, hidden tests, and sibling workspaces outside the worktree; run evaluation through a dedicated local service/CLI.
  - **Tier 2 (Strict Benchmark Isolation)**: run Workers and the evaluator under separate OS UIDs / unprivileged sandboxes / containers so cross-workspace and hidden-test reads are prevented by the OS kernel.
- Reports must always state which isolation tier was active.

## 6. Phased Delivery Plan

| Milestone | Scope | Verification Gate |
| --- | --- | --- |
| **M1: Orca Native Board (Backend + CLI)** | SQLite schema, `orchestration.board.*` RPCs, CLI `board-post/list/read`, `boardEnabled` Run flag, capability `orchestration.board.v1` | Targeted `vitest` suites (DB migration, RPC parity, cross-Run denial, `reader_kind` separation, CLI formatting) |
| **M1.5: Orca Runs & Board UI (Renderer)** | `SidebarNav` `Runs` entry, `Runs` page (`Overview` live worker cards + activity rail + read-only `Board` tab), terminal header quick-jump pills, live `orchestration.board.updated` refresh, `operator_ui` read isolation | Renderer `vitest` component tests + live visual check on a sample Run |
| **M2: Swarm Peer Runner** | `swarm/peer_swarm/` stdlib runner, prompt builder, deadline/teardown/usage-preserve, board export & archive integration | Offline Python `unittest` suite (fake Orca CLI, interleaved schedule, teardown invariants) |
| **M3: Live Smoke Validation** | Deploy updated `orcad` (separately authorized) → 2-Agent × 20 min smoke on first pilot task | Verify end-to-end `board-post/list/read`, UI live Board rendering, evaluator queue, deadline stop, usage snapshot, archive read-back |
| **M4: Controlled Pilot** | Multi-batch Independent vs Team comparison (team = independent statistical unit) | Pre-registered metrics: best valid score vs budget/time/tokens, valid submission rate, board read/write audit, optional offline hidden eval |

## 7. Claims and Non-Authorization

- Passing M1/M2 offline tests does not prove live runtime readiness or benchmark validity.
- Implementing M1 requires a separate, explicitly authorized deployment/restart to activate `orchestration.board.v1` on any live host.
- Starting live Workers requires explicit user confirmation of `max_workers`, model profile, budget/time cap, and target workspace baseline.
