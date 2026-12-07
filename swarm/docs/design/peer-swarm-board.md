# Design: Peer Swarm and Native Orca Board (`orchestration.board.*`)

> **Status:** Design draft, not implemented. M0 decisions are frozen in [peer-swarm-m0-decisions.md](peer-swarm-m0-decisions.md) (D1, issue #136); the native feasibility check it records remains BLOCKED, and the native prerequisites it lists (N1/N2) are not implemented. This document authorizes no code implementation, deployment, service restart, Agent startup, evaluator execution, or migration of existing Runs.

## 1. Motivation and Scope

Follow-up proposal (not implemented): [task-scoped launch and automatic directories](peer-task-launch/README.md)
separates reusable host configuration from each task's draft and frozen launch snapshot, with four UI
design screens. It does not change the current launch/profile contract or authorize execution.

Peer Swarm is **decentralized parallel exploration**: peers independently attempt the same optimization, debugging, or research problem and each produces complete candidates. There is **no Coordinator LLM** assigning subproblems, steering research, reviewing intermediate ideas, or synthesizing a solution.

A deterministic controller handles lifecycle, concurrency, deadlines, accounting and evidence. Optional sharing uses a **pull-only, Run-scoped Board**: Workers browse titles, read selected posts and publish findings. Board events never wake Workers or inject terminal input. Existing mailbox semantics remain for lifecycle messages, not as a second peer-sharing channel.

Two separable deliveries:

- **Native Board:** a general Orca capability, optionally enabled on a Run; useful independently of Peer Runner.
- **Peer Runner:** a new execution path, not an alternative name for Strict Coordinator TUI or its retired Supervisor. It needs its own owner/lifecycle contract before it can reuse native Workers.

Benchmarks supply the first validation adapter, not the core protocol. Host identities, runtime IDs, model/profile paths, deployment records and experiment artifacts belong in deployment/private policy, not this public document. Private pilot plans must pin a revision of this contract and reconcile deviations before execution; historical installation checks do not prove current readiness.

### v1 scope

One execution host and one selected native runtime; isolated Git worktrees; homogeneous, explicitly approved Worker profiles; fixed membership; no automatic replacement after a Worker fails. A single trial scheduler manages one or more Runs. Federation, controller takeover after identity loss, automatic merging, human research hints and adaptive research scheduling are out of scope. Folder workspaces remain supported by existing Orca features but Peer v1 rejects them explicitly rather than treating them as Git worktrees.

## 2. Reusing Existing Orca Primitives — and Their Limits

| Concept | Reuse | Boundary / required work |
| --- | --- | --- |
| Sharing group | One native Run | Board ON: one Run per team. Board OFF: one Run per independent Worker. |
| Member workspace | One Orca worktree per Worker | Pin base SHA; separate directories/branches do not provide OS security isolation. |
| Member execution | `orchestration.workerStart`, Task, Dispatch, native readiness | Requires an authorized Run owner; cannot be called by an arbitrary Python process. |
| Admission | One start grant per Run | Native limit counts that grant's active dispatches, not all trial processes or all Runs. |
| Usage | `worker-usage-preserve` and provider session evidence | Preserve before release; final vs pre-stop snapshots and missing counters must be distinguished. |
| Archive | Existing copy/hash/read-back discipline; `delivery_archive.py` where applicable | The helper currently requires an issue and worktree selector; it is not a general trial exporter. |
| Retrospective | Existing transcript fact extractors and `issue-retrospective` where applicable | A trial summary alone does not satisfy issue-based inputs or establish provider coverage. |

### 2.1 Native owner identity is a blocking dependency

The current source imposes three constraints (source-layout paths below are relative to the repository root):

1. `orca/src/main/runtime/rpc/methods/orchestration/runs/strict-run-create.ts`: `runCreateGranted` requires `requireStrictTerminalCaller`, then pins that authority as the strict Run owner.
2. `orca/src/main/runtime/rpc/methods/orchestration/worker/workers.ts`: `workerStart` resolves the caller's current Run and checks its pinned Coordinator authority. An explicit `--run` does not bypass this binding.
3. `orca/src/main/runtime/orchestration/db/runs/run-create.ts`: a caller already bound to a strict Run cannot rebind to another Run. One controller terminal cannot simply create all independent Runs.

**Proposed v1 route:** one dedicated native controller terminal per Run, running a deterministic program, not an LLM. The native field may still be named `coordinator`; it identifies a lifecycle owner, not a research manager. A separate trial scheduler passes fixed launch/stop intents to these controllers; it does not borrow their credentials or call owner-only RPCs on their behalf.

This route is **not yet proven supported**. M0 must map and exercise the exact native launch/caller-proof path for a non-LLM program, including completion consumption/ACK, stop, usage preservation, release and owner retirement. A blank terminal, a hand-filled `--from`, or copied identity environment is not proof. If the route cannot satisfy existing checks, Peer Runner is blocked pending a separately reviewed controller-authority extension; do not downgrade to legacy Runs or launch a dummy Coordinator LLM.

**M0 result ([decision record §2](peer-swarm-m0-decisions.md#2-d1-1-非-llm-控制器的-caller-proof问题-1)):** no supported non-LLM route exists — the launch token is minted only for a `launchConfig` create and survives a runtime restart only through TUI-agent records — so the controller identity is **BLOCKED** on **N1**. The exact call/permission table for the full lifecycle is in record §3; the live probe itself was not authorized.

The controller accepts only the pinned trial plan and lifecycle intents; it cannot post findings, change prompts, make research-dependent candidate choices or relay research messages between peers. Final candidate selection is a deterministic application of the predeclared rule (§5.3), not a controller judgement. Only the bound controller consumes its Run's lifecycle inbox. Completion is recorded and acknowledged through the native protocol, not inferred from an idle title.

### 2.2 Grant, trial and concurrency are different scopes

[Start grant](start-grant.md) remains authoritative for grant semantics and implementation status. In particular:

- `start_grant_runs.grant_id` is a primary key: **one grant → at most one Run**. Each independent Run needs its own approved grant; the Runner cannot derive new grants from one grant.
- Native admission counts `pending` / `dispatched` dispatches under that grant. It is not an OS process limit; settled dispatches can cease counting before all processes are verified stopped.
- Grant deadline/revocation blocks new admission; it does not stop an already-running Worker. Spend and writable roots are declarations/audit inputs, not hard billing or filesystem barriers.

The trial plan therefore carries two limits:

| Limit | Owner | Enforcement claim |
| --- | --- | --- |
| Per-Run `grant.maxWorkers` | Native runtime | Atomic dispatch admission for the bound Run only. |
| Trial `max_workers` | Single deterministic scheduler | Reservations across all Runs, including starting, stopping and unresolved starts; released only after positive exit/resource reconciliation. Not a native cross-Run cap. |

Use one execution-host-local scheduler lock and durable journal per trial; controllers accept only scheduler-reserved launch intents. A duplicate scheduler must refuse before spawning. A restart first reconciles all reservations with native objects and process evidence. Unknown starts keep their slots. No nested Agents or extra Runs may bypass the user's limit. Controller processes make no model calls and are accounted separately from Worker slots.

v1 does not promise a machine-wide cap across unrelated trials, protection from an out-of-band launcher, or automatic takeover of a lost strict owner. Declare the limit scope in UI and reports, and serialize trials when no separately approved resource allocator exists.

## 3. Orca Native Board (`orchestration.board.*`)

### 3.1 Capability and immutable Run configuration

- Proposed capability `orchestration.board.v1` covers the complete backend/CLI contract below, including observer/export operations. Advertise it only when those methods, permissions and schemas are wired in both desktop and headless runtimes.
- `boardEnabled` defaults to `false` on ordinary and granted Run creation. Persist it, return it in Run receipts, and include it in create replay/conflict checks. A retry cannot silently turn sharing on or off.
- **v1 choice: bind approved configuration, not just replay arguments.** Propose a versioned grant field `boardConfigHash`, minted from canonical `{boardEnabled, membershipPolicy, quotas}` with defaults resolved explicitly. Require it for every Peer grant (including Board OFF) and granted Board-ON creation; verify it on initial create and against the immutable Run configuration **before** `admitStartGrant` can return `replayed: true`. The current function in `orca/src/main/runtime/orchestration/db/runs/run-create.ts` checks objective/caller but not these parameters. Changed enablement/quotas must refuse without writes, not replay the old Run. M0 must approve the grant schema/capability extension; legacy grants remain readable and retain ordinary Board-OFF behavior, but cannot silently gain Board permission or enter Peer mode. **M0 froze** an optional, both-or-neither `boardConfig` + `boardConfigHash` pair (required field would make every stored grant unreadable), the check order inside `admitStartGrant`, and the replay/refusal codes: see [decision record §4](peer-swarm-m0-decisions.md#4-d1-3-grant-的-boardconfig--boardconfighash-扩展问题-1-的授权面).
- Enabled Boards fix membership policy and quotas at creation. They cannot be toggled during a trial. A disabled Run returns `board_disabled` after caller authorization, including on observer/export calls.
- Callers check capability **before any launch side effects**; no fallback to shared files or mailbox. Missing capability is not an empty Board.
- Board capability alone does not authorize Peer launch or prove Runner availability. M2/M3 must define a separate, versioned Peer launch/status contract and readiness check, even for Board-OFF launches.

Old clients retain Board-OFF behavior; new clients must not rely on an optional field that an old server can silently strip. Follow the source-side `orca/docs/reference/remote-wire-compatibility.md`, including mixed-version event transport and both skew directions.

### 3.2 Storage and invariants

Use additive migration in the existing orchestration SQLite database. The following is the **logical schema for M0 review**, not migration code:

| Table | Required fields / keys | Invariants |
| --- | --- | --- |
| `orchestration_boards` | `run_id` PK/FK, immutable quotas, `next_post_seq`, `next_access_seq`, `revision`, byte/count totals, `closed_at` | Created only for enabled Runs; close is one-way. Counter updates and inserts share a transaction. <br>实现读法：本行按「一行 / 每个**已配置**的 Run」读（§16.8），语句边界（单次 INSERT、不可 DELETE、计数器只增不减）见 §16.11。 |
| `orchestration_board_posts` | `post_id` PK, `run_id` FK, per-Run `seq`, `author_dispatch_id`, `author_terminal_id`, `title`, `body`, `tags_json`, `body_bytes`, `created_at` | Unique `(run_id, seq)` and `(run_id, post_id)`; append-only; author comes from verified Worker dispatch. |
| `orchestration_board_accesses` | `access_id` PK, `run_id`, per-Run `seq`, `reader_dispatch_id`, `reader_terminal_id`, `operation` (`list` / `read`), query metadata, returned post IDs, original response descriptor (schema version, cursors/high-water marks), response byte count, `created_at` | Worker accesses only; unique `(run_id, seq)`; immutable, bounded rows; no body duplication. A read names one post in the same Run. |
| `orchestration_board_member_revocations` | `(run_id, dispatch_id)` PK/FK, server `revoked_at`, owner authority reference, reason | Append-only, no reinstatement; immediately fences that member independently of dispatch settlement. |

All timestamps come from the server. Foreign keys and validation prevent dangling Run/post/dispatch references and cross-Run post attribution; do not rely on globally unique IDs alone. No cascade or retention task may delete evidence from an active/unarchived trial. Posts and accesses are immutable; Board counters/closed state are the only mutable rows.

Sequence allocation, quota checks, post/access append and mutation receipt completion must be atomic. Reuse native request identity/receipt machinery, including payload conflict detection and authority checks; do not invent a second idempotency scheme. Denial causes no post/access or notification. Events are emitted only after commit and are hints, not the durable history.

**Lightweight replay receipts:** `boardList` / `boardRead` store only a versioned `access_id` reference plus native request/payload/authority bindings, never the full returned list/body in the generic receipt table. Reconstruct the original response from the immutable access descriptor and referenced posts, not a fresh list query; cursors and high-water marks must also replay unchanged. The native receipt writer/replay adapter must support this form end-to-end, not wrap it in another full-response receipt. Retain referenced records through the receipt's supported lifetime; missing records cause an explicit replay-unavailable error, not re-execution. Include compact receipt bytes in the access storage budget and test growth against reference size, not `reads × body size`.

### 3.3 RPC and CLI surface

Keep **three Worker commands**, plus explicit observer/export operations. Names below are proposed, not available commands:

| RPC / CLI suffix under `orca orchestration` | Caller / effect | Contract |
| --- | --- | --- |
| `boardPost` / `board-post` | Active member Worker; mutation | `--run`, `--title`, exactly one of `--body` / `--body-file`, repeated `--tag`; append and return metadata including author dispatch and `seq`. |
| `boardList` / `board-list` | Active member Worker; audit mutation | Metadata only: IDs, seq, title, author, tags, bytes, time. `--since`, `--limit`, optional tag/author filters. Records which metadata was returned. |
| `boardRead` / `board-read` | Active member Worker; audit mutation | `--run`, `--post`; return full post and record access. Does not execute or apply its content. |
| `boardInspect` / `board-inspect` | Verified Run owner or authorized observer; read-only | Metadata page, optional post detail, counts and paginated Worker access details; no Worker access row is created. Used by UI and operator inspection. |
| `boardExport` / `board-export` | Verified Run owner or authorized observer; read-only | Snapshot descriptor and bounded pages of posts/accesses/configuration for archive. Does not manufacture Worker reads. |
| `boardClose` / `board-close` | Verified Run owner; idempotent mutation | Close Worker posting/browsing at trial cutoff; observer/export remain readable. Cannot reopen. |
| `boardRevokeMember` / `board-revoke-member` | Verified Run owner; idempotent mutation | `--run`, `--dispatch`, `--reason`; persist the member revocation at cutoff without waiting for stop/settlement. Does not stop the process or release a slot. |

**Paging and replay:**

- List ascending by `seq > since` (default `since=0`); default limit 50, maximum 200. Return `nextSince`, `hasMore`, and snapshot high-water marks. Tag/author filters bind to the cursor; changing them starts a new traversal. UI may reverse loaded rows, not cursor semantics.
- A list/read retry with the same native request identity returns the same result and does not create another access. An intentional later call uses a new identity and counts as another access; distinct readers are a separate metric. Reauthorize every replay so a former member cannot use cached receipts to recover access.
- Export takes post/access high-water marks, counts, closed state and member revocations in one read transaction; every page carries the same opaque snapshot reference bound to runtime/database generation, Run and filters. Later appends/revocations/close are excluded from that snapshot. A stale/unavailable snapshot refuses explicitly, never silently mixes generations. Export itself creates no Board access rows.
- Final export is taken after cutoff and quiescence (§4.3). A live export is only an interim snapshot, even when internally consistent. No direct SQLite scraping by the Runner or renderer.

**Proposed server-side bounds (freeze in M0 and return effective values):**

- Title: trimmed, nonempty, at most 200 UTF-8 bytes; body: nonempty, at most 32 KiB UTF-8 bytes.
- Tags: at most 8 unique nonempty strings, each at most 32 UTF-8 bytes.
- Per Run: at most 4,096 posts, 128 MiB of body data and 100,000 access rows; additionally cap combined serialized access data and its lightweight replay receipts at 64 MiB, with at most 16 KiB of query/returned-ID/response-descriptor metadata per access row. The first exhausted bound wins. Native mutation-receipt storage must have a compatible size/retention policy; retaining full list/read responses outside these tables must not silently defeat the storage bound.
- Per Worker: at most 10 posts and 120 list/read accesses in a rolling 60-second server window. Replays do not consume a second quota. Do not reset limits by reconnecting a terminal.
- Structured refusals include `board_disabled`, `board_run_mismatch`, `board_closed`, `board_member_revoked`, `board_quota_exceeded`, `board_rate_limited`, `board_snapshot_stale`; invalid arguments and caller denials reuse native errors. Return retry timing for rate refusal; no automatic retry storm.
- Quota exhaustion refuses new Worker access rather than serving unaudited content. Observer/close/export have separately bounded pages and cannot be blocked by the Worker access quota. Database/disk failure remains an explicit evidence gap and must not delay stop indefinitely.

These limits bound growth; they are not performance claims. A representative volume/paging test is required before advertising v1.

### 3.4 Caller verification, isolation and audit meaning

- Worker identity, dispatch membership and Run are derived server-side from existing caller evidence, including live incarnation/session binding. A terminal ID supplied by the client is not sufficient. Released/reused terminals cannot inherit old membership.
- UI/operator inspection uses an authenticated observer path scoped to the selected runtime and permitted Run, not a fabricated terminal ID. M0 must map that path in both desktop and headless RPC authorization. Workers cannot select an observer role or use inspect/export to avoid audit. **M0 chose** "verified Run owner, or the control-plane caller that presents no active-member evidence for that Run", with one shared server-side predicate and `board_observer_required` for a member that calls an observer method; it also recorded the same-UID limit (a process can drop its evidence), so this is discipline, not isolation — see [decision record §5.4](peer-swarm-m0-decisions.md#54-观察者导出权限冻结问题-3).
- Only active, non-revoked member Workers post/list/read. **Choose Board-side revocation (option A), not a new native dispatch status.** Check the revocation in the same transaction as each post/access admission and before serving any replay. Once `boardRevokeMember` commits, no later admission succeeds even while the Worker remains dispatched during stop grace. Previously admitted/in-flight responses cannot be retracted; record the boundary rather than claiming instantaneous erasure. Controllers and humans cannot post in v1. Finalized/closed Boards remain inspectable by authorized observers, not writable by old members.
- Every lookup joins on both Run and post/dispatch identity. Authorization precedes data-dependent replies. UI subscriptions enforce the same Run scope and never broadcast titles or IDs to unauthorized callers.
- Board OFF guarantees **no Board sharing**, not zero cross-agent visibility. Mailbox, source-control refs/objects, shared home directories, evaluator results and network access are separate channels; see §5.

An access record proves that the server accepted an operation and prepared its response, **not** that delivery succeeded, the model understood it, or a discovery was adopted. Titles and tags convey information too, hence list accesses are recorded. Analysis may correlate accesses with later candidate diffs, but cannot call the audit alone a causal propagation trace.

UI read ratios count distinct member dispatches with a body-read event, excluding the author, over the fixed admitted roster excluding the author. For four admitted members the denominator is three; self-reads and repeated reads remain in raw audit only. A one-member Run displays `N/A`, not `0/0`. Late membership/replacements are outside v1. Observer opens never count as Worker reads or Worker token usage; exact Board-attributable tokens cannot be inferred from byte counts.

### 3.5 Orca UI integration: minimum first, richer observation later

Reuse Orca surfaces, not a separate dashboard. Follow `orca/docs/STYLEGUIDE.md` (source layout) and existing components, localization, keyboard and remote-loading behavior. No new renderer-owned agent-status cache or screen-scraping status classifier.

#### A. Composer entry (M3, after Runner integration)

Extend `Single Agent | Swarm Coordinator` with `Peer Swarm`, without persisting a new global default. The existing [Swarm entry](new-workspace-swarm-launch/README.md) only constructs/delivers a Coordinator prompt; that is **not** a launch adapter for a non-LLM Runner.

| Field | Proposed UI | Validation / meaning |
| --- | --- | --- |
| Peers | Integer, suggested 4, range 1–32 | Team size (ON) or independent population size (OFF); not automatically the concurrency limit. |
| Shared Board | ON/OFF | ON: one team Run; OFF: one Run/grant/controller per Worker. Summary must update counts. |
| Trial `max_workers` | Explicit positive integer confirmation | Applies across these Runs. A team must fit concurrently; independent populations may be scheduled in waves. |
| Time limit | Suggested 60m | Worker execution allowance; show separate trial latest-start/absolute stop deadlines. |
| Evaluator | Optional configured adapter selector | Show its public command as a hint; arbitrary free-text shell commands are not trusted adapter configuration. |

Model/profile, scope, budget, archive/working locations and operation permissions are resolved from the explicit deployment configuration and current authorization. No private paths are compiled into `orca/`; the selected Agent must resolve to an approved Worker profile, not a Coordinator profile by analogy. Defaults are suggestions, not permission to incur costs.

The submit chain is **validate → display resolved trial/grant/Run counts and authorization → confirm → execution-host Peer launch adapter → durable launch receipt → observe**. Duplicate clicks/replies reconcile the same launch request. Missing inputs, unsupported controller identity or launch capability block before creating worktrees or terminals. Never silently fall back to a Coordinator prompt or Single Agent.

Example summaries: `4 peers · Board ON · 1 Run · 4 worktrees · Workers ≤ 4` versus `4 independent peers · Board OFF · 4 Runs · 4 worktrees · Workers ≤ 2`. Include non-LLM controller count separately and avoid presenting a per-Worker timer as one shared team deadline.

#### B. Minimum Runs/Board view (M3)

Add `Runs` to `SidebarNav`, leaving default `WorktreeList` behavior unchanged. Show existing Runs when supported; hide unavailable Board actions rather than inventing empty data. Minimum tabs are `Workers` and `Board`, with a compact lifecycle/deadline summary and terminal links. Board is read-only for humans.

| Display / action | Source / behavior |
| --- | --- |
| Run mode, members, deadlines, trial limit, stop progress | Versioned Peer plan/status projection from M2; not inferred from `boardEnabled`. |
| Agent status / liveness | Existing execution-host canonical status store; process verdicts remain `live` / `unverifiable` / `exited`. |
| Post list, detail, tag/author filters, access counts | `boardInspect`; body only when opened, paginated audit details on demand. |
| Usage | Provider/native usage with source and observation time; missing/stale values remain unknown/stale, never zero. |
| Stop Run | Authorized request to its lifecycle owner, invoking §4.3; show `stop requested` until positively settled. Disabled when that control route is unavailable. |
| Optional evaluation status / scores | Evaluator's versioned result records, not parsed from terminal text or self-reported Board tags. |

A proposed Board-first observation layout — two-pane Runs page, selected-Run Board summary,
operation-labelled access audit, and distinct configuration/closure/freshness states — is specified in
[runs-page-ui.md](runs-page-ui.md) (issue #192). Its synthetic mockup is not live evidence; Worker
protocol changes, cross-Run summaries and read ratios are separate follow-ups. It changes no
requirement in this section and implements nothing.

UI-only `orchestration.board.updated` is a commit-time invalidation hint containing `{runId, revision, latestPostSeq, latestAccessSeq}`. Posts/accesses invalidate counts; member revocation and whole-Board close also advance the revision and invalidate permissions. Coalesce notifications; on reconnect or revision gaps re-fetch the authoritative projection. A missed event must not lose posts. Use the supported remote event transport and capability checks, not a desktop-only callback. No Worker notification, pane input, attention/wakeup or model turn is permitted from this event.

Markdown/code rendering treats post content as untrusted: sanitize HTML/URLs, do not auto-fetch remote images, execute commands or auto-apply diffs. Errors, Board disabled, no posts, stale connection, quota refusal and unavailable status are distinct states.

#### C. Full Overview (M5 / D7)

For complete-product delivery, the richer `Overview` adds live Worker cards, activity rail, diff summaries, terminal-header quick-jumps and, when an evaluator is configured, `Submissions`, best-candidate strip and score-over-time plots. Each field must have an authoritative source in the table above (or a reviewed extension). Evaluator activity is an overlay, not a new agent-status vocabulary. Missing data hides the optional feature or shows unknown; it never produces a synthetic best score.

**Reviewed extension — the Runner's two observation projections.** The rows above name the sources, but two of them are not reachable from the bridge: the member→Run/dispatch binding lives in the per-Run controller's slot log, and evaluator records live in a private store whose root the plan does not carry. D7 therefore adds two files the **scheduler** writes inside the trial state directory, and `orchestration.peerStatus` reads back unchanged:

| File | Written from | What it may contain |
| --- | --- | --- |
| `members.v1.json` | plan + `controller.fold` of each slot log + capture row + a bounded `git diff --numstat` of the worktree | one row per planned member: run/dispatch ids, controller terminal, worktree, bounded diff summary, usage *coverage*, per-member gaps |
| `evaluation.v1.json` | the evaluator's own `archive_summary` document | public submission records, the frozen preselection, the declared rule, counts — **never** `claimed`, manifests, harness output or hidden scores |

The bridge adds `configured` (from the recorded plan) and the source, and computes nothing else; the renderer joins a member row to its native fleet row on `dispatchId`, which is identity, not inference. Field rules:

| Field | Source | Freshness | Unknown behaviour |
| --- | --- | --- | --- |
| Worker card state | slot-log `controller.fold` (dispatch) else controller phase | written each scheduler poll | `unknown` / "not started yet"; never `done` |
| Liveness glyph | native fleet `liveness.verdict` when the dispatch joins | per `workerList` read | falls back to the member fact; a failed fleet read is named stale, not an exit |
| Diff summary | live `git diff --numstat HEAD` + untracked count | each poll | `diff: null` + `diff_summary_unavailable`; a clean tree is a measured `0` |
| Usage | capture's pre-release record | after capture | `coverage: unknown`, `tokens: null`, `final: false` — never `0` |
| Activity | the Runner journal's own lines, bounded tail | each poll | no journal → no rail + gap; a truncated tail says so |
| Submissions / scores | evaluator records via `archive_summary` | each poll while running, again at capture | section hidden when the plan declares no evaluator; configured-but-absent is `source: 'absent'` + gap |
| Best candidate | the frozen selection, else the same declared rule over eligible rows | with the projection | "no eligible result yet"; a Worker's own claim is never scored |
| Score over time | `finishedAt` × public `score`, plotted by the renderer | with the projection | nothing is plotted rather than a synthetic zero; one point is not drawn as a trend |

Hidden scores are audit evidence only: the projection records `hidden.recorded` as a boolean and never the values, and no code path may reselect a candidate from them (§5.3).

**M3 replaced the launch and Board sketches with captures from the real renderer** (the headless I
run in `orca/tests/e2e/peer-composer-runs-board-ui.spec.ts`, synthetic fixture profile, no model
call). They are evidence of the *minimum* surfaces only: the composer shows the resolved trial and
the confirm step, the Runs page shows the bridge's projection for a trial whose scheduler is a stub,
and the Board capture is the `board_disabled` state — no Worker ever posted, so no populated Board was
observed. The evaluator command field, single countdown, tab set and read-ratio denominator the
sketches showed are still not implemented, and the text contract above remains authoritative.

![Capture: the composer's Peer mode with the resolved trial](assets/peer-swarm-launch-entry-ui.png)

![Capture: the Runs view with one trial's projection](assets/peer-swarm-runs-trial-ui.png)

![Capture: a Run with no Board configuration](assets/peer-swarm-board-ui.png)

![Capture: the Overview with two worker cards, the activity rail and the evaluator records](assets/peer-swarm-runtime-overview-ui.png)

### 3.6 Expected implementation touchpoints

- Native RPC contracts/params, mutation receipt classification (including audited reads), capabilities, error passthrough, CLI specs/handlers and Run create/show/replay receipts.
- Orchestration DB migrations/stores: configuration, sequences, immutable post/access history, quota admission, snapshots and close.
- Runtime authorization for member vs observer vs owner, strict Worker effect permissions, renderer/remote event routing; both desktop and headless entry points.
- Python `peer_swarm/`: plan validation, trial scheduler, per-Run controller, state journal, native lifecycle adapter and archive adapter; standard library only.
- Renderer composer launch bridge and Runs/Board projection; existing canonical status and terminal/diff navigation, not a parallel store.
- Entry docs, skill/policy routing and packaging: add a Peer path to `entry-paths.md` and `README.md` only with explicit implementation status. Existing strict/goal-loop Runs retain their original contracts; no automatic migration.

## 4. Swarm Generic Peer Runner (`swarm/peer_swarm/`)

### 4.1 Fixed plan and provisioning

A proposed `peer-trial-v1` plan is fixed before side effects. M0 defines its serialized schema and versioned launch/status/stop adapter. Required inputs:

- Trial identity, raw task prompt/hash, authorization source, explicit runtime/CLI identity and private-policy entry/pin; absolute **working directory** and distinct **archive directory**, both resolved on the execution host.
- Target repo, scaffold provenance, base SHA, per-member worktree selectors after provisioning, initial file manifest and permitted edit surface; no floating branch as the final baseline.
- Fixed group/member assignment and order seed, full Worker profile/runtime pins, Board options/quotas and approved per-Run grant references. Planned Run/controller entries are logical slots, not pre-existing terminals or binding receipts; append actual native bindings to a separate execution journal as each wave is provisioned, without rewriting the fixed plan.
- Trial `max_workers`, group size, launch-skew tolerance, startup timeout, per-Worker duration, absolute trial deadline, stop grace, evaluator-drain timeout, failure/retry policy and total budget/submission limits. Values are explicit, not invented by the controller.
- Evaluator adapter/version/config hash or explicit `none`; score direction, validity and tie-breaking/selection rules; isolation tier and limitations; usage sources and permitted missing-data behavior.

Prepare one clean worktree per Worker from the pinned scaffold. Record the upstream task commit and the sanitized scaffold commit separately: extracting allowed files into a clean repository creates a different commit, not the upstream SHA. Do not retain hidden/evaluator files in readable scaffold Git history, objects or refs. Verify resolved path, branch, HEAD and initial contents before launch; setup hooks may change them and must be included or rejected. Keep evaluator code, hidden data and shared leaderboard files out of the scaffold, but do not call this security isolation.

Provision with persistent native request identities; record Run/worktree/terminal/dispatch receipts as each side effect is confirmed. On partial provisioning failure, stop new starts and reconcile the existing objects. Do not delete evidence or create a second population because a response was lost. Each Worker receives the same base task/profile/resources; team prompts add only the fixed short Board usage block. Record all effective prompt differences, including automatic repository instructions. **The block is frozen as text** in [`docs/peer-swarm/worker-board-block.md`](../peer-swarm/worker-board-block.md) (issue #193); it travels inside the plan's hashed `task.prompt`, so no Runner or preamble change carries it. The one audit behind that text — what a Worker is and is not told at dispatch — is at [`docs/peer-swarm/worker-board-usage.md`](../peer-swarm/worker-board-usage.md).

### 4.2 Scheduling, clocks and recovery

- The trial scheduler reserves **a whole team** before launching it; no serial scheduling of a four-person team through two slots. Interleave/randomize complete team waves and equal-size independent comparison blocks, not individual team members across nonoverlapping hours.
- **Board-OFF controllers are lazy, per wave:** create/bind a Run and its dedicated controller only after that wave has reservations and its pre-approved grants are revalidated. For 16 independent peers with `max_workers=4`, the plan names 16 grants/logical Run slots, but at most four unreclaimed controller terminals are provisioned at once. Before admitting the next wave, confirm the previous owners' required capture/release/retirement and terminal reclamation; an unverifiable controller still occupies this separate controller capacity. Keep historical Run/receipt records, never rebind an old controller to the next Run, and never auto-renew a grant that expired while queued.
- Worker time starts at execution-host confirmation that its task prompt was submitted, not at a local UI click. Each gets `min(start + allowance, absolute trial deadline)`; report startup overhead separately. All starts must meet the pinned launch-skew tolerance. A failed/late start aborts that group according to the predeclared rule; no replacement or silent reduction in team size.
- Evaluator queue wait counts against wall-clock time. Stop accepting new evaluations at the Worker's cutoff. Budget/submission caps identify which component enforces them; lagging usage snapshots only permit best-effort budget stopping, never a hard billing claim.
- Controllers journal lifecycle intents before effects, consume native completion/failure once, then settle/ACK. Idle is not completion. No research prompts, progress nudges or model calls from the scheduler.
- All timers/control live on the execution host; closing the observer UI must not stop scheduling or deadline handling. Reconciliation preserves original deadlines, group assignment, Board history, requests and archive directory.
- Startup/controller failure, transport loss and runtime restart are different fault classes. On unavailable control, stop new admissions, retain reservations and report process state as `unverifiable`, never `exited`. Original identity loss blocks owner actions; v1 does not mint a replacement owner or continue through a different runtime.

**Deadline fault boundary:** a Python timer is not a hard stop after its process dies; grant expiry is not a kill switch. M0 must identify a supported execution-host stop guardian and its legitimate authority/resource scope, independent of the trial scheduler's liveness. **M0 found** no native deadline timer and no non-owner stop path for a granted (strict) Run: the terminal daemon's own systemd scope survives a runtime restart but has no trial semantics, and `worker-stop`/`worker-release` require the pinned coordinator's live proof, so no separate host guardian can stop a strict Run's Workers — deadline enforcement for strict Runs is BLOCKED on a native operator stop authority (N3) and must not be described as unattended; faults it cannot cover are listed explicitly — see [decision record §6](peer-swarm-m0-decisions.md#6-d1-5-跨-run-预留懒创建deadline-故障模型与合法-guardian问题-2). M2 must implement and test the chosen route before claiming unattended deadline enforcement. If no route survives a specified fault, report that fault as unsupported, require a separately approved supervised stop procedure, and do not label the deployment unattended-ready. No credential copying, broad process-name kills or automatic service restart is an acceptable substitute.

### 4.3 Bounded teardown and final evidence

Persisted states: `prepared → provisioning → running → stopping → quiescent → captured → released → archived`. A partial/failed step records its reason and outstanding resources; it does not advance to a successful state. A failure can enter `stopping` from provisioning/running. Stop completion and archive completion are separate verdicts.

1. **Cutoff:** persist the stop reason; close new trial admissions on whole-trial stop, not ordinary completion of one wave. At each Worker cutoff the evaluator rejects new submissions for that member; for an enabled Board, commit `boardRevokeMember` before waiting for quiescence, independently of later dispatch settlement/release. At whole-Run stop, `boardClose` fences all members instead. Record fence request/commit times and any failed or late cutoff; bounded fence failure must not postpone the process-stop request or be reported as successful revocation. Dispatch stop requests promptly; snapshot/export failures must not delay them. Use a pre-stop usage snapshot only if needed by a provider, with a bounded timeout, and label it provisional.
2. **Quiesce:** each legitimate controller uses the native stop/settlement path. Within the pinned grace, positively verify the exact Worker incarnation and relevant child processes have stopped. Drain or cancel pre-cutoff evaluator requests under the predeclared policy and separate timeout. A missing terminal, stop request acceptance or completed dispatch is not exit evidence.
3. **Capture:** after writers are quiescent, preserve final usage **before release**, immutable evaluator candidates/results, Board snapshot/access log, final HEAD plus binary/staged/unstaged diffs and permitted untracked files. Final code is evidence, not automatically the chosen candidate. Include complete session/provider mappings and transcript coverage. If late usage cannot be read, retain the provisional snapshot and a coverage gap; do not relabel it final.
4. **Release:** finish native settlement/ACK and release only reconciled resources. Retire the owner only when its required lifecycle actions are complete. No automatic worktree deletion, merge, archive flag update or removal of failed attempts.
5. **Archive:** copy the captured bundle to the already registered archive, write the index/manifest, read the copies back and recompute hashes. Retry copying/verifying the same capture, never restart Workers or re-export live data under the old snapshot identity. If release succeeded but archive failed, report both facts separately.

Store in `trial-summary.json`: plan/version/hash, baseline and effective prompts/profiles, member → grant/Run/controller/worktree/dispatch/provider-session mapping, timestamps/deadlines, reservation/peak/attempt counts, stop/exit evidence, evaluator queue/submission/candidate IDs and hashes, selection decisions, Board snapshot/counts/quotas, usage sources/coverage, isolation tier and every unresolved resource. Unknown usage stays null/unknown, not zero; aggregate cumulative session snapshots by their proper delta, not by summing them.

Archive integration must not fabricate issue numbers. For an issue-backed trial, reuse `delivery_archive.py` only with real issue/worktree inputs and a member manifest. For issue-less trials, M0/M2 must define and validate a compatible explicit trial index/adapter; existing issue-based retrospective tooling is not assumed to accept it. **M0 chose** one append-only index with a new `trial` key and `trial-<id>-<slug>` name rather than a second index file — see [decision record §7](peer-swarm-m0-decisions.md#7-d1-6-无-issue-归档-adapter-与-usagetranscript-存活窗口问题-5). Follow repository archive rules (resolved filesystem, per-file hashes, file/directory fsync where required, no global `sync`). Provider parsing and retrospective coverage are checked per chosen profile, not promised for all Agents by naming the skill.

### 4.4 Pluggable evaluator contract

The generic Runner knows no benchmark-specific edit range, script or scoring formula. An evaluator adapter must expose versioned submit/status/result/cutoff behavior and supply:

- **Attribution and idempotency:** bind submission to trial/Run/member and request ID. Same request/hash returns the same submission; different bytes conflict. A Worker cannot fetch another group's candidates or results. A content cache must not leak cross-group timing or results; declare/disable it for comparisons.
- **Immutable input:** accept candidate bytes (or safely copy a validated regular file), hash/store them before queueing, and evaluate that exact copy. Reject symlinks, traversal, unexpected paths/types and mutable-path races. If only one file is submitted, claim validity only of the reconstructed candidate; auditing unrelated worktree edits is a separate check.
- **Edit surface:** reconstruct from the pinned clean baseline and validate protected prefix/suffix or explicit allowed hunks against those bytes. Numeric line ranges refer to the baseline, not the shifted candidate. Test insertions/deletions at both boundaries. Record other repository edits as violations where the task forbids them.
- **Execution isolation:** the trusted service stores results/hidden data but runs candidate code in a disposable execution context, never importing submitted Python into the trusted service process. Sanitize subprocess environment/descriptors so they do not inherit service/Orca/model credentials. Public evaluation exposes no hidden-test files; offline hidden evaluation necessarily supplies test inputs, but its logs/results have no return channel to active Workers. These are enforceable isolation claims only with the Tier 2 restrictions in §5; a same-UID Tier 1 subprocess remains cooperative and can bypass environment hygiene through other access paths.
- **Resource/queue policy:** fixed thread counts, CPU/memory/time/output limits, bounded outstanding submissions per member and deterministic fair scheduling. Record accepted, queued, started and finished timestamps, runtime/scorer versions, public metrics and typed errors. `taskset` is CPU affinity, **not exclusive physical-core allocation**; topology, SMT siblings, allowed cpusets and contention need separate verification.
- **Finalization:** default selection considers only valid public results returned before that Worker's cutoff. Late/drained results are archived but ineligible, and draining never extends research time. Any alternative policy must be fixed before launch and used identically for both arms.
- **Hidden evaluation:** freeze candidate selection before offline hidden scoring; do not use hidden scores to choose a different candidate. No public shared leaderboard or upstream benchmark checkout is modified as a side effect.

## 5. Isolation Boundaries and Controlled Pilot

### 5.1 Isolation tiers and threat model

**Tier 1 — internal smoke:** clean scaffold worktrees, pinned prompts, scoped Board APIs and a separate evaluator queue. Same-UID Workers can still inspect sibling paths, shared Git objects/refs, home directories, evaluator files or credentials. RPC membership checks do not close those channels. Report this as cooperative, non-security-isolated validation, not “no cross-agent communication”.

**Tier 2 — controlled comparison with enforced isolation:** separate Worker security contexts and a separate trusted evaluator service, with tested filesystem, credential, process and network policies. Merely changing the evaluator service UID is insufficient: submitted code executing as that UID acquires its access. Keep its execution compartment separate from the service and hidden-data store. Likewise, different worktree directories sharing a readable Git common directory are not isolated repositories.

The isolation plan must address privilege escalation (including inherited sudo rights), shared sockets/home/cache, external network/Git access, hidden tests obtainable from a public upstream, and non-Board Orca surfaces (mailbox, terminal/file APIs, other groups' metrics). If a channel is only prohibited by prompt, label it policy-only. A benchmark called “hidden” is withheld during this trial, not necessarily secret or uncontaminated training data.

Tier 1 results may support plumbing and exploratory observations; a claim about isolation-controlled collaboration requires Tier 2 evidence, or explicitly narrows its claim to the cooperative setting. Installing UIDs/sandboxes or changing service privileges is a separate authorized deployment, never an automatic fallback.

### 5.2 Evaluator calibration before Agent starts

A CPU optimization pilot must first pin benchmark/package/scaffold/scorer commits, dependencies, task metadata, allowed edits, dataset/seed hashes, metric direction and aggregation. Discover commands from the **installed version**; task names and package names may differ, and an older deployment recipe is not a command contract.

Re-run all selected built-in baselines in the exact evaluation slots, including warmup/repetition policy and thread settings. Measure score variance and queue/service times under both one-slot and planned multi-slot load. Predeclare acceptable noise and validation thresholds; if they fail, fix/calibrate before collecting comparison samples. A host logical CPU count does not establish available physical cores or exclusive capacity. Historical leaderboard scores from other hardware are not the local performance baseline.

Calibration with hidden data remains operator-only and does not enter Worker prompts/results. Resource pins and calibration evidence belong in the private adapter plan; general CPU installation context is in [MLS-Bench Local Conda](../deploy/mls-bench-local-conda.md), whose commands still require version verification.

### 5.3 Fair comparison and candidate selection

- Compare an N-member Board team against **best-of-N independent Workers**, with independent members preassigned to comparison blocks before execution. Board-OFF Runs remain separate; the comparison block is a statistical grouping, not a shared Run.
- Use the same model/profile, scaffold, base task, per-member time, submission allowances and aggregate budget. Record Board prompt overhead and browsing tokens within actual session usage; the treatment costs are not subtracted away.
- Randomize/interleave whole team waves and matched independent blocks with a recorded seed. Team members overlap in time; do not manufacture an apparent four-person team by scheduling them sequentially. Report actual launch skew, overlap, queue wait, throttling and incomplete/aborted groups.
- Primary statistical units are team vs independent block, not their individual members. For example, two four-person teams versus eight independents gives **two team and two best-of-four control samples per batch**. Three batches yield six units per arm, not 24 independent team-member observations. Such a small pilot is exploratory, not a general effectiveness proof.
- Predeclare score direction, finite/valid score rules and tie breaks (e.g. earliest accepted submission, then candidate hash). First freeze each member's best eligible public candidate; then choose the team/block primary candidate by the same public rule. Hidden-score all selected member candidates if desired, but report the preselected team/block candidate as primary; do not report hidden best-of-N as if it had been chosen without hidden data.
- Failures, invalid submissions, partial populations and missing usage remain visible under the predefined analysis policy. Never replace only the unfavorable arm or drop stopped trials after seeing scores. Budget-normalized comparisons report unknown denominators rather than fabricated ratios.

Report best valid public score vs elapsed time/tokens/cost, valid submission rate, time to first valid result, queue/runtime distribution, raw and unique Board accesses, and optional hidden score of the preselected candidate. Access-to-candidate correlations are exploratory; no causality is implied by a read event alone.

## 6. Phased Delivery Plan and Verification

These are **planned gates, none executed for this design**. Use the D/I/L distinction in [reliability](../testing/reliability.md); Peer validation is a separate profile and cannot be called the existing hierarchical `swarm-reliability-v2` core suite PASS.

| Milestone | Scope | Required evidence before advancing |
| --- | --- | --- |
| **M0: contracts and feasibility** | Freeze plan/API/quota schemas, non-LLM owner route, per-Run grants/trial reservations, observer authorization, deadline fault model/guardian and issue-less archive route | Written decision record with exact native calls/permissions and failure behavior; separately authorized isolated native feasibility check of controller proof and two distinct Run owners. Unsupported routes stay BLOCKED. |
| **M1: Native Board backend + CLI** | DB, Worker commands, inspect/export/close/member revocation, capability and grant-bound Run config/replay | Targeted vitest: migration, identity/run isolation, receipt replay, concurrent seq/quota admission, paging/export, volume bounds, no Worker wakeups, headless/desktop RPC parity and mixed versions. |
| **M2: minimal Peer Runner** | Stdlib plan/scheduler/controllers, native lifecycle client adapter, deadlines, reconciliation, snapshots, archive and evaluator protocol adapter; required native bridge/guardian changes tracked separately below | Targeted Python tests with fake native/evaluator for deterministic branches; isolated native integration for real owner/stop/ACK/release behavior. Fake success alone is insufficient. Versioned launch/status/stop contract exposed for M3. |
| **M3: minimum UI + actual launch bridge** | Composer confirmation/launch, compact Runs/Workers/Board view, authorized stop, remote refresh | Component tests plus real headless rendered creation/observation/stop flow against M2; Board-OFF population counts, missing capability, duplicate submit, reconnect/stale state, observer non-contamination. No real model costs without separate authorization. |
| **M4: live smoke** | Separately authorized deployment and a short two-Worker team trial on one adapter | Real Board interaction, scoped evaluator submission, deadline stop/quiescence, final usage coverage, immutable snapshots and archive read-back; targeted fault exercises below. No effectiveness conclusion. |
| **M5: richer observation / independent controlled pilot** | Full Overview/evaluator UI for the complete-product Epic; separately authorized calibrated comparison (§5) | UI acceptance and experiment evidence are separate. Rich UI does not block minimum smoke; experiment completion or positive benefit does not block software delivery. |

**M1 status (D2 only):** the **backend half** of M1 — Board storage and migration, member/observer/owner authorization, quotas and rate limits, the seven `orchestration.board.*` RPC methods, audited reads with lightweight replay receipts, and the grant-bound immutable Run configuration (alias D2, issue #137) — is implemented on branch `runrunliuliu/peer-swarm-m1-native-board` (schema `f1ec1e6c`, configuration `a511d6b7`, store `c6399e06`, RPC `865bbc69`, documents `9925e24e`/`de9d59ae`) with **D-level evidence only**; the targeted vitest areas are listed in [`orca/docs/reference/native-board.md`](../../../orca/docs/reference/native-board.md). It has been reviewed twice by independent Tasks, and the second review's three blockers (a closed Board reopened by `INSERT OR REPLACE`; a false foreign-key rationale; a record-level refusal code flattened on the wire) plus its eleven document claims are fixed in the commit that follows `de9d59ae` on this branch, with tests named in the same reference doc. The **CLI half remains D3** (no `board-*` verb, no remote observer/event transport) and the view remains D6, so the capability advertises the backend methods only. The M0 live/native check and this table's native assertions are **unchanged, not run and BLOCKED**, not passed. This status paragraph adds no requirement and removes none.

**M3 status (D-level plus one I-level wiring run):** the **renderer half** — the composer's Peer
mode (peer count, Board ON/OFF, trial `max_workers`, per-Worker time limit, the configured evaluator
and the profile's authorization summary), the two-step validate/confirm/launch chain against
`orchestration.peerLaunch`, the durable launch receipts, and the minimum Runs view (the host's
`peerList` launch catalogue merged with this device's receipts, the trial projection from
`peerStatus`, `runList` catalogue, `workerList` with the canonical status vocabulary,
`boardInspect` with sanitized bodies and on-demand audit, and `peerStop`) — is implemented in
`orca/src/renderer/src/components/runs/`, `components/new-workspace/NewWorkspaceComposerPeerSection.tsx`
and `orca/src/shared/peer-trial-compose.ts`, with its operation reference and evidence table in
[`orca/docs/reference/peer-launch-ui.md`](../../../orca/docs/reference/peer-launch-ui.md). Evidence is
**D** (component/unit tests) plus one **I** run: a real headless renderer, IPC, runtime, orchestration
database, a real `peerLaunch`, a supervised **stub** scheduler and a real `peerStop`. There was no
Worker, Run, controller terminal, model call or evaluator, so **L stays NOT_RUN**, and the Board
capture is the `board_disabled` state. Known gaps are listed in that reference: no trial→Run
attribution in the catalogue, no usage display (added by D7/M5, below), per-Run stop intentionally
absent, and the profile stored as a settings document rather than a path.

**M5/D7 status (D-level plus the same I-level wiring run):** the **Overview** — worker cards (member,
group/order, run/dispatch ids, worktree, bounded diff summary, usage coverage, per-member gaps, a
terminal-header quick-jump when the native fleet row names a handle), the bounded Runner-journal
activity rail, and the evaluator section (public submissions, best-candidate strip with the frozen
or the declared rule, score-over-time plot, ineligible/late markers, hidden-recorded notice) — is
implemented in `orca/src/renderer/src/components/runs/PeerOverviewPanel.tsx`,
`lib/peer-overview-projection.ts` and the bridge's `peer-overview-projection.ts`, fed by the Runner's
`members.v1.json` / `evaluation.v1.json` (new `swarm/peer_swarm/overview.py`). Evidence is **D**
(component, unit and Python tests) plus one **I** run: the same headless renderer path as M3, now with
the stub scheduler writing both projections, which is what the Overview capture above shows. That run
still has **no Worker, Run, controller terminal, model call or evaluator service**, so the diff and
score numbers in it are stub fixtures and **L stays NOT_RUN**. The reference and its evidence table are
in [`orca/docs/reference/peer-launch-ui.md`](../../../orca/docs/reference/peer-launch-ui.md); the
Runner-side projection contract is in [`peer-swarm/runner.md`](../peer-swarm/runner.md) §4.1.

M1 and M2 implementation can overlap only after their M0 contracts are fixed. A CLI-only M4 smoke may precede M3, but must explicitly exclude UI acceptance; a claim of the full launch/observe path requires M3 as well. Existing plans using the old “M1.5 UI / M3 smoke / M4 pilot” numbering must map by **scope**, not silently reuse those labels.

### Issue decomposition and closure ownership

Use one **complete-product Epic**, seven development issues and two separate acceptance/experiment issues. The labels below are planning aliases, **not GitHub issue numbers**. The Epic explicitly includes Composer, Runs/Board, stop controls **and full Overview/evaluation observation** (§3.5C); the optional benchmark experiment is linked but non-blocking.

| Alias | Issue scope | Owned documentation / acceptance |
| --- | --- | --- |
| D1 | M0 contracts and native feasibility | Fixed design revision, exact native calls/permissions, open/blocked findings and implementation dependencies. No unapproved live probes. |
| D2 | Native Board backend: configuration/grant binding, storage, RPC authorization, lightweight replay, member revocation, quotas and snapshots | Backend/API contract and the corresponding M1 deterministic/native assertions. |
| D3 | Board CLI, observer/export transport integration, capabilities and remote UI-only events | CLI/operator examples, error/version behavior, desktop/headless parity; no Worker wakeups. |
| D4 | Python Peer Runner core: scheduler/controllers, native client adapters, lazy waves, cutoff/reconciliation, usage and archive | Runner plan/operation/recovery documentation; add the CLI Peer route and its actual readiness to `entry-paths.md` / `README.md`. No new TypeScript RPC/runtime authority hidden in this issue. |
| D5 | Generic evaluator protocol and first reusable MLS-Bench adapter | Adapter configuration/interface, validity/cutoff/selection rules, isolation limits and calibration procedure; fixtures and reusable code only. |
| D6 | Composer launch integration and minimum Runs/Workers/Board UI | UI instructions and replacement launch/Board captures; update `entry-paths.md` / `README.md` with UI availability and end-to-end launch/observe/stop evidence. |
| D7 | Full Overview and evaluation observation (§3.5C) | Worker cards, activity/submission views, score plots and navigation with authoritative sources; replace the deferred Overview sketch and document degraded states. |
| A1 | Separately authorized real end-to-end/fault acceptance | Board-ON collaboration and Board-OFF waves, cutoff/resource reconciliation, usage gaps and archive read-back; preserve exact scope/fault-model evidence. |
| E1 | Separately authorized controlled comparison (§5) | Calibration, pre-registered matched units/selection, isolation evidence and results including negative or inconclusive outcomes. Not a software-close prerequisite. |

**Cross-layer split after D1:** D4 stays in `swarm/peer_swarm/` and related Python tests/docs. If existing Orca primitives cannot supply the approved owner route, add **N1: native controller authority**. If UI → Runner launch/status/stop or the host stop guardian needs new TypeScript RPC/runtime behavior, add **N2: native bridge/guardian** (split further if needed), with its own permissions, compatibility and tests. D4 consumes those contracts and D6 integrates them; neither silently implements the native prerequisite. The seven development issues are a base breakdown, not a cap that forces missing work into an oversized PR.

**D5 public boundary:** only general protocols and public, reusable adapter code/configuration schemas belong in `swarm-orca`. Host paths, private Conda locations, credentials, real calibration/submission data, deployment-specific policies and live IDs stay in the private execution plan/archive. Public fixtures must be synthetic or appropriately distributable; document procedure, not private results.

**Dependencies and completion:** D1 fixes interfaces before dependent implementation; D2/D3 and D4/D5 may then progress in parallel, with native prerequisites explicitly blocking their dependent acceptance. D6 needs the Board/Runner/native bridge integration. D7 may follow D6 without delaying A1's minimum-path acceptance. The minimum delivery is D1–D6 + A1 and applicable native prerequisites; the **complete-product Epic closes only after D1–D7 + A1 and all required native prerequisites** are accepted and integrated into the confirmed target branch. Later D7 changes need their own affected integration evidence. E1 is a separate linked experiment: no positive score gain is required to close either software delivery or an honestly reported experiment. Missing live authorization leaves A1 blocked, not passed.

Before creating the issues, publish the reviewed document revision and cite its immutable commit in every issue. Each issue states dependencies, write scope, confirmed baseline/worktree binding before modification, observable acceptance, owned documentation and operational authorization exclusions. Subsequent contract changes update the design and affected issues explicitly; a tracking issue is not a deployment/start grant. This section creates no issues, commits or operational authorization.

### Minimum failure matrix

| Boundary | Deterministic / native assertion | Live evidence when authorized |
| --- | --- | --- |
| Caller/Board isolation | Wrong Run/post, forged observer, reused terminal, closed/disabled Board all refuse; no body/title leaks | Two distinct Runs plus observer; authorized members succeed and cross-Run operations fail. |
| Pull-only / audit | Post/read/list replay exactly once; observer/export do not count; no terminal/wakeup path; list titles audited | Peer deliberately pulls a post; record any later use separately. No observed adoption is a valid experimental outcome, not a Board failure. |
| Capacity / partial launch | Duplicate scheduler, concurrent reservations, unknown spawn and team startup failure never overbook or silently reduce group size; Board-OFF lazy waves bound controller terminals and preserve queued grant deadlines | Positive Worker/process inventory vs reservations; no replacement while prior start remains unknown. |
| Cutoff / stop | Slow export, usage failure, evaluator backlog and failed close cannot postpone stop indefinitely; concurrent member revocation vs post/list/read/replay tested while dispatch remains active in stop grace | Deadline/authorized Stop reaches verified quiescence within the declared grace, or reports unresolved resources without release claims. |
| Fault recovery | Scheduler/controller/runtime loss distinguished; original intents reconciled, no deadline reset, duplicate launch or owner takeover | Separately authorized fault on isolated resources; guardian/approved stop procedure works under exactly the declared fault model. |
| Evaluator | Boundary edits, path races, duplicate submissions, cross-group reads, forged/invalid metrics, queue fairness and hidden-data access tested | Execute frozen candidate bytes in the declared isolation tier; slot/thread/noise evidence and cutoff eligibility retained. |
| Archive / versions | Snapshot pages consistent across concurrent appends; partial copy retries same capture; stale cursor and old runtime fail clearly | Hash read-back from actual archive filesystem; complete member map and explicit usage/transcript gaps. |

Run the narrow affected modules, not whole suites by default. Orca vitest batches always use `--maxWorkers=2`; Python uses the repository's targeted/blast runner and reports mode/job count. Test additions and executions are separate claims. Save command, baseline, result, scope and gaps; screenshots/mockups or offline helpers are not live acceptance.

### M0 decisions that must close before a launch implementation is accepted

1. Can a non-LLM native controller obtain and retain valid caller proof for the full lifecycle? What exact supported launch route does it use?
2. Which execution-host guardian can stop scoped resources if the scheduler or Run controller dies, and which faults remain unsupported? No unattended claim without this answer.
3. Which native observer authority allows UI/export but cannot be claimed by Workers, on both transports? Verify the chosen Board-side member revocation fence, including concurrent admission/replay during stop grace; do not substitute dispatch activity for this fence.
4. What versioned launch/status/stop bridge joins composer → scheduler → per-Run owner without carrying credentials in the renderer?
5. Which archive adapter supports trials without an issue, and which chosen provider's final usage/transcript survives stop but precedes release?

M0 fixes these interfaces and bounds; it does not broaden this task's operational authorization or make the draft an available execution path. The frozen answers, the exact native calls/permissions, the supported/unsupported fault set, and the N1/N2 dependency split are in [peer-swarm-m0-decisions.md](peer-swarm-m0-decisions.md).

## 7. Claims and Non-Authorization

- Native Board isolation, quota enforcement, Peer launching and deadline control above are **requirements**, not current runtime claims.
- No Coordinator LLM means no research manager, not no owner identity, no lifecycle messages or no deterministic control process.
- Passing offline tests proves only their asserted logic. Deployment, real native identity/lifecycle behavior, real Agent collaboration, security isolation and experimental benefit require distinct evidence.
- Runtime/CLI capability checks and exact target/profile/baseline, working/archive locations, concurrency, budgets, time limits and allowed fault operations must be confirmed before live work. Existing private policy may require an explicit Peer-path approval; this design does not override it.
- Deployment/restart, privilege/sandbox changes, Agent/evaluator starts, training, merge and cleanup are separately authorized. No existing Run or policy is silently migrated by this document.
