# Worker Board usage: audit, gap table and where the conventions live

Issue #193. This document records **what was read, what is already stated, and what is missing** for a
Peer Worker's use of the Run-scoped Native Board. It is the audit behind
[worker-board-block.md](worker-board-block.md), which is the only artefact this change adds to the
prompt path.

Status: documentation, tests, and one explicit Orca composer entry. No `peer_swarm/` runtime code, no
plan schema, no RPC contract and no deployment changed; the only `orca/` change is the composer
guidance described below, which writes the block into the visible task text through the existing
`setPrompt` and adds no hash path. **The real-Agent layer is NOT RUN** (§6).

## 1. What was read

| Entry point | What it was read for |
| --- | --- |
| `swarm/peer_swarm/controller.py` (`_dispatch`, `_revalidate_grant`, `_close_board`) | what the controller actually sends a Worker, and what it does to the Board at cutoff |
| `swarm/peer_swarm/native.py` (`worker_start`, `board_*`) | the exact CLI argv, i.e. which flag carries the prompt |
| `swarm/peer_swarm/plan.py` (`validate`) | what a plan pins about the prompt and about `board.enabled` |
| `swarm/docs/peer-swarm/plan-skeleton.md`, `runner.md`, `experiment-e1-prereg.md`, `evaluator.md` | the plan/pre-registration rules a team prompt must satisfy |
| `swarm/examples/peer-trial-plan-*.example.json` | the committed prompt shape |
| `swarm/docs/design/peer-swarm-board.md` §3.1–§3.5, §4.1, §5 | the frozen semantics: role split, audit meaning, Board OFF, prompt-delta rule |
| `swarm/docs/design/runs-page-ui.md` §7 | the #192 follow-up note on Worker instructions (no implementation there) |
| `orca/src/cli/specs/orchestration-board-specs.ts` | the seven verbs, caller roles, documented bounds |
| `orca/src/cli/bundled-skill-guides.ts` (`ORCHESTRATION_MARKDOWN`, `ORCHESTRATION_BOARD_REFERENCE_MARKDOWN`) | the user-facing guide and its `board` reference, i.e. what a Worker can actually load |
| `orca/src/cli/handlers/orchestration/board-handlers.ts` | how `--from` is resolved for member vs observer verbs |
| `orca/src/cli/specs/orchestration.ts`, `orchestration-worker-specs.ts`, `handlers/orchestration/run-handlers.ts` | `run-current` vs `worker-show`: which one answers "what is my Run" |
| `orca/src/main/runtime/orchestration/preamble.ts`, `worker/local-worker-start.ts`, `runs/dispatch-methods.ts` | the injected preamble: what a Worker is told, and how the Task spec is recorded/read back |
| `orca/docs/reference/native-board.md` §What it is, §Authorization, §Audit and receipts, §What this does not do | the backend contract and the audit's evidentiary limit |
| `git grep -i board -- 'swarm/skills'` (exit 1, no match) | whether any role skill already carries a Board convention |
| `orca/src/main/runtime/rpc/methods/orchestration/board/*.test.ts`, `db/board/board-{quota,replay,receipts}*.test.ts`, `cli/handlers/orchestration/board-cli.test.ts` | which behaviours already have deterministic evidence |

Not read: any deployed artifact, any private policy file, any real trial's captured prompt or Board
export. Nothing outside this worktree was searched.

## 2. What is already stated, and where

These claims exist today. The new block defers to them instead of restating them, so there is no
second specification to drift.

| Convention | Already stated in | What it says |
| --- | --- | --- |
| Board is Run-scoped and pull-only; no wake, no automatic turn | `native-board.md` §What it is; design §3.1; bundled `board` reference "Member verbs" | "nothing is pushed, no post wakes a Worker, and reading it never starts a model turn" |
| The seven verbs and who may call them | `orchestration-board-specs.ts`; bundled `board` reference §Who may call what; `native-board.md` §Authorization | member verbs = active Dispatch of the Run; observer = owner/control plane; a member calling an observer verb is `board_observer_required` |
| Every refusal code and what to do | bundled `board` reference §"Failure codes to act on"; `native-board.md` §Refusal codes | one row per code, including `board_disabled`, `board_closed`, `board_member_revoked`, `board_quota_exceeded`, `board_rate_limited`, `board_capability_missing` |
| Paging and incremental reads | `orchestration-board-specs.ts` (`board-list` notes); bundled `board` reference; design §3.3 | ascending `seq > --since`, default 50 / max 200, keep `--tag`/`--author` fixed for one traversal, follow `nextSince` while `hasMore` |
| Replay semantics | design §3.3; `native-board.md` §Audit and receipts; `board-receipts.test.ts` | same request id → same page/cursor/high-water, re-authorized first, no second access row |
| Post content is data, not instructions | `orchestration-board-specs.ts` (`board-read` notes); bundled `board` reference; design §3.5 / `runs-page-ui.md` §3.1 | "Orca does not execute or apply anything a post says" |
| An access row is not understanding | `native-board.md` §Audit and receipts (final bullet); design §3.4 | "It does not prove delivery, comprehension or adoption" |
| Board OFF is not isolation | design §3.4 (last bullet) + §5; `native-board.md` §What this does not do | no Board sharing ≠ zero cross-agent visibility; mailbox, git refs, shared home, evaluator results and network are separate channels |
| Rate/quota bounds are real | design §3.3 (frozen numbers); `board-quota.test.ts` | 10 posts / 120 accesses per Worker per rolling 60 s window; quota exhaustion refuses rather than serving unaudited content |
| Capability missing ≠ empty Board | `native-board.md` §Capability; `board-cli.test.ts` | an old runtime's `method_not_found` becomes `board_capability_missing`, never an empty result and never a shared-file fallback |

## 3. How a Peer Worker actually learns about the Board today

Four separate facts, each verified in the baseline:

1. **The dispatch path carries no Board text.** `Controller._dispatch` sets
   `prompt = self.plan["task"]["prompt"]` and passes it straight to
   `Native.worker_start(prompt=…)`, which builds `orca orchestration worker-start --spec <prompt>`.
   The controller also passes `--run`, but that binds the Dispatch; it is not part of the text. So a
   Worker's Board information is exactly what the operator wrote into the plan's prompt.
   The plan's Board state (`board.enabled`) is a plan-document property, checked by `plan.validate`
   and re-checked against the grant by `_revalidate_grant`; it is never stated to the Worker.
2. **The injected preamble says nothing about the Board.** `buildDispatchPreamble` emits the
   coordinator handle, Task ID, the `send`/`ask`/`check` recipes, the post-completion rule, an
   optional drift section and an optional sub-dispatch section, then `=== TASK ===` + the spec. It
   contains no Board verb, no pointer to `orca skills get orchestration`, and no Run ID.
3. **The composer now offers the block as an explicit action.** With Board ON,
   `NewWorkspaceComposerPeerBoardGuidance` ("Add Board usage instructions") writes
   `BOARD_USAGE_PROMPT_BLOCK` from `orca/src/shared/board-usage-prompt.ts` into the visible prompt
   through the composer's own `setPrompt`; the draft then saves that prompt verbatim, so the existing
   `taskSha256`, review and plan pin cover it with no new hash path. It never appends on its own, does
   not duplicate an existing block, is disabled for an empty task, and when Board is switched OFF it
   offers removal instead of rewriting the text.
4. **The guide is reachable, not pushed.** `orca skills get orchestration` has a
   "Native Board (pull-only, optional)" section listing all seven verbs and pointing at
   `references/board.md`; `orca skills get orchestration --reference board` resolves that reference
   (8.9 KB, with the refusal table above). A Worker that runs either command gets correct guidance —
   but nothing in its launch makes it do so.

A correlated fact worth recording rather than fixing: the Run ID is **not** in the preamble, and
`run-current` resolves a *coordinator* binding (`getCurrentRunForCoordinator`), so it is the wrong verb
for a Worker. The supported answer already exists — `worker-show --dispatch <id>` returns
`dispatch.runId` (over `--json`: `result.dispatch.runId`), and the dispatch ID is in the preamble it
must copy anyway. What was missing is any document telling a Worker that; `worker-board-block.md`
supplies it, and `board-worker-chain.test.ts` pins it (with the member's own caller context, then
`run-show` for `result.run.boardEnabled`).

One corollary for every later claim in this document: `dispatch-show --task … --preamble` is a
**derived preview** of the Task's current `spec` (`dispatch: null` / `ctx_preview` before any
Dispatch), not a record of what was sent. What the call that started the Worker reports is a ladder, not
a receipt for content: `injected` says a send was attempted, `prompt.stages` containing `input_accepted`
says the terminal took the bytes, and `turn_started` says a provider turn was observed for that request.
None of those is "read", "understood" or "adopted"; the transcript covers what appeared, and adoption
is not provable here at all. The block document's evidence table carries that ladder; this file does not upgrade
any of those into a delivered claim.

Inside this repository, `swarm/skills/**` mentions the Board nowhere (`git grep -i board` over that
tree exits 1), and Peer Workers get no brief document at all: `peer_swarm/` writes only the evaluator
binding into a member worktree (`worker.write_binding`), which is evaluator-scoped, absent in trials
without an evaluator, and not a Board discovery path.

## 4. Gap table

"Landing" says where a convention should live, not what exists yet. **Covered** rows need no change.

| # | Gap (field / behaviour) | Evidence | Landing | State |
| --- | --- | --- | --- | --- |
| G1 | The "fixed short Board usage block" the design and the pre-registration both require did not exist as text, so a team prompt delta could not be reproduced | design §4.1; `experiment-e1-prereg.md` §4 row `Team prompt delta`; no file contained it | prompt block (plan `task.prompt`) | **filled here**: [worker-board-block.md](worker-board-block.md) |
| G2 | A Worker is never told its own Run, and the obvious verb (`run-current`) answers for a coordinator only | `preamble.ts` (no run id); `runs.ts` `runCurrent`; `worker-show` returns `dispatch.runId` | prompt block + a test pinning the discovery path | **filled here** (block §"Find out", `board-worker-chain.test.ts`) |
| G3 | `--from` is undocumented for Board verbs: it is a caller handle, a claim, and cannot substitute for session/membership | `orchestration-board-specs.ts` `identityFlagRoles.from = caller`; `board-handlers.ts` `boardCaller`/`observerCaller`; `board-methods.test.ts` "requires live caller proof, not a --from handle"; the bundled reference never mentions `--from` | prompt block (one sentence); the runtime guide is not the layer for a Peer convention | **filled here** (block §Identity) |
| G4 | No Worker-facing convention on *what* to post, and no statement that an author's own claim is not an evaluator result | design §5.3 and `runs-page-ui.md` §3.1 say "a Worker's own claim is never scored", but only to the UI/analysis reader; no Worker-facing text | prompt block | **filled here** |
| G5 | No rule against moving whole logs, credentials or hidden evaluation material into posts | `native-board.md` bounds bytes and treats content as untrusted, but no text forbids secrets or hidden scores in a body | prompt block | **filled here** |
| G6 | No browsing cadence: the guide says "choices are yours", and nothing names the checkpoints or forbids polling | bundled `board` reference closing line; design §3.1 ("pull-only") | prompt block (three checkpoints, no loop) | **filled here** |
| G7 | Board OFF ≠ isolation is stated only in design/backend docs, which a Worker never reads | design §3.4/§5; `native-board.md` §What this does not do | prompt block (inside the `board_disabled` bullet) | **filled here** |
| G8 | The refusal-vs-channel-switch rule (do not reach for the observer path, a shared file or the mailbox) is implied by design but never spelled out for a Worker | design §3.4 ("Workers cannot select an observer role or use inspect/export to avoid audit") | prompt block | **filled here** |
| G9 | Verbs, paging, replay, refusal codes for a Worker | bundled `board` reference + the tests in §2 | already covered; block points at it | **covered** |
| G10 | Replay / paging / revocation / closed / quota / rate / capability behaviour | `board-receipts.test.ts`, `board-quota.test.ts`, `board-replay.test.ts`, `board-cli.test.ts`, `board-methods.test.ts` | already covered | **covered** (this change adds the cross-member chain, §5) |
| G11 | Nothing in the runtime tells a Worker a Board exists | `preamble.ts`; `_dispatch` | **not filled on purpose**: adding Board text to every Worker's preamble would change every non-Board dispatch and is not justified by a Peer-only convention | **deliberate non-goal** |
| G12 | Whether past trials' prompts contained any Board text | no trial record in this repository understands `task.prompt` | **unknown, not inferred** (§6) | **unverified** |

## 5. What this change adds

- [worker-board-block.md](worker-board-block.md): the fixed block, its composition rule, the read-back
  command, and the Board-OFF arm rule.
- `orca/src/shared/board-usage-prompt.ts`, `NewWorkspaceComposerPeerBoardGuidance.tsx` and the
  `NewWorkspaceComposerPeerSection.tsx` wiring: the explicit "Add Board usage instructions" action
  (§3 item 3). It writes `BOARD_USAGE_PROMPT_BLOCK` into the visible prompt through `setPrompt`,
  never appends on its own, and changes no hash path, RPC or schema.
- A pointer from [plan-skeleton.md](plan-skeleton.md) §5 (copy rules),
  [experiment-e1-prereg.md](experiment-e1-prereg.md) §4 (the factor now names a file), design §4.1 and
  [entry-paths.md](../entry-paths.md) (the peer-swarm routing row), so an operator writing a team plan
  finds the block without searching.
- `swarm/tests/core/test_peer_worker_board_block.py`: pins the canonical block's required content, its
  byte bound, the `CLI`-prefix rule (no bare `orca`, no angle-bracket placeholders), the quota/rate and
  empty-page wording, that it claims no push/wake/fallback, and that the operating documents reference
  it. It also pins the read-back correction in the block document itself.
- `swarm/tests/peer_board_block_fixture.py`: the one reader of the canonical fenced block (it does not
  compose or normalise a prompt), so no test copies the text.
- `swarm/tests/core/test_peer_runner_controller.py`: the same canonical text through
  `Controller._dispatch` → the **real** `NativeClient.worker_start` (captured `--spec` argv) → the fake
  receipt; plus the Board-OFF arm (raw prompt only, no runner-side injection) and the stale-pin refusal
  at load time.
- `swarm/tests/core/test_peer_runner_native.py` and `..._runner_plan.py`: the existing adapter and
  plan-pin tests already cover the `--spec` argv and a stale `promptSha256`; this change adds no
  duplicate for the block.
- `orca/src/main/runtime/rpc/methods/orchestration/worker/composed-workers.test.ts`: the regression on
  the **Peer entrance itself** — `orchestration.workerStart` with a real canonical spec. It asserts both
  halves of that handler: `db.getTask(...).spec` is the composed prompt, and the mocked
  `sendTerminalAgentPrompt` received a preamble whose `=== TASK ===` suffix is that same text with the
  block exactly once, under a non-default execution-host prefix (`orca-ide`, not a bare `orca`).
- `orca/src/main/runtime/rpc/methods/orchestration/board/board-worker-chain.test.ts`: the synthetic
  chain of §6 (A posts → B lists metadata → B reads body → observer inspects), the audit rows'
  `operation`/reader/returned ids, `accessCount` invariance across an observer read, a two-page
  traversal, a replay, and the OFF / closed / revoked states on that same chain.
- `orca/src/cli/orchestration-guide-board-reference.test.ts`: pins the cross-layer dependency the block
  introduces — `orca skills get orchestration` keeps a Board section, `--reference board` still
  resolves, and that reference still carries the refusal codes and the pull-only /
  data-not-instructions statements the block defers to.

None of this alters a Runner behaviour, a plan schema, an RPC contract or a pin.

## 6. Verification layers

| Layer | Status |
| --- | --- |
| D — static / deterministic | The swarm doc test, one controller→real-`NativeClient` argv test, the orca `workerStart` delivery test, the Board chain and the guide-reference pin. Mocks, an in-memory SQLite database, synthetic Dispatch rows and a mocked authority context are allowed at this layer. |
| I — native integration with a real runtime/CLI | **NOT RUN.** No `orca` binary was driven, no terminal, Run or Worker existed, and no real provider turn was observed. The prompt-encoding slice in this change stops at the argv string a subprocess would receive; it does not prove `worker-start` accepted it. |
| L — real Agent loop | **NOT RUN.** No Agent, trial, Run, terminal or model call was created for this change, and the issue requires separate authorization and a bounded budget. No fixture, mockup or screenshot is offered as a substitute, and "collaboration works" is **not** claimed. |

What the D chain covers, precisely: two synthetic member Dispatches on one Board-enabled Run plus one
observer, driven through the production RPC handlers, the store, the audit writer and the quota/refusal
paths, with the audit read back from `orchestration_board_accesses`. What it does **not** cover: a real
CLI round trip, a real runtime identity, a real terminal sending or receiving the preamble, or any model
behaviour. The delivery path is covered in slices, and each slice stops where it says it stops:

| Claim | Slice that covers it | Stops at |
| --- | --- | --- |
| The block is the canonical text | `test_peer_worker_board_block` (one fenced block, <4 KiB, required content) | the document |
| A stale pin is refused (existing test, not added here) | `test_peer_runner_plan` (`prompt_hash_mismatch`) | plan validation |
| The controller hands the plan prompt over unchanged | `test_peer_runner_controller` (fake native boundary) | the prompt argument |
| The real adapter encodes it into `--spec` | `test_peer_runner_controller` (`RecordingNative`) and `test_peer_runner_native` | the argv string |
| `workerStart` persists the spec and sends it once | `composed-workers.test.ts` (real handler, mocked runtime send) | the `sendTerminalAgentPrompt` argument |
| A preview is not an injection record; `input_accepted` is not a turn and neither is understanding | the block document's evidence table, pinned by `test_peer_worker_board_block` | documentation |

**Not covered by any of them** — stated rather than implied: the real CLI's flag parsing of `--spec`
(`orca orchestration worker-start --spec …` → the `orchestration.workerStart` RPC), the actual PTY
acceptance of the preamble, and any provider turning it into a model turn. The D tests start at the RPC
boundary and stop at a mocked send, so "the composed prompt reaches a Worker's terminal" is a claim
about the code path, not an observation of one.

So: it is accurate to say the D-level chain shows the server path, the audit rows and the refusal
states, and that the delivery text is preserved from the plan document to the RPC send call. It is not
accurate to say the guidance was delivered to a Worker, that a Worker read it, or that any collaboration
happened.
