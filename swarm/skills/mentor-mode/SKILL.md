---
name: mentor-mode
description: >-
  Two-role supervised collaboration inside one worktree: a single-writer Worker executes while a
  read-only Mentor (stronger model) reviews at four fixed checkpoints over the existing
  `orca orchestration` mailbox. Use when a task pairs a cheaper writing model with a stronger
  read-only reviewer, or when asked to run mentor mode / 辅导者模式. Not a replacement for the
  strict Coordinator path, Peer Swarm, or ordinary single-agent work; it grants no write, merge,
  deploy or delivery authority to either role.
---

# Mentor mode

Paths are relative to this file (`skills/mentor-mode/`). Role details live in
[references/mentor.md](references/mentor.md) and [references/worker.md](references/worker.md);
this file is the shared protocol both roles read first.

Mentor mode pairs two TUI agents in **one worktree** on **one lightweight orchestration Run**:

- **Worker (执行者)** — the only writer. Holds all file edits, all mutating git commands, and all
  test/build execution that writes into the worktree.
- **Mentor (辅导者)** — read-only reviewer on a stronger model. Reads code and diffs, runs
  read-only commands, replies through the same mailbox. Never writes a file, never mutates git
  state, never runs a command that produces artifacts inside the worktree.

The channel is the existing `orca orchestration` native messaging (mailbox `send` /
`check --wait`); this skill adds no new transport, scheduler, or gate. Checkpoint
posts and verdict waits go through the helper
[scripts/checkpoint.py](scripts/checkpoint.py): `send` proves the message was
enqueued before any wait is allowed (`queued` / `rejected` / `unknown`), and
`await` runs one bounded `check --wait` on the caller's own mailbox, matches the
reply to the peer and checkpoint, and ACKs the whole batch. Resolve exact
commands with `orca skills get orchestration` and `--help`; do not invent flags.

## 1. Invariants

1. **Single writer.** Exactly one role writes. If both agents can edit, the mode has already
   failed — `git status` can no longer attribute a change to a role.
2. **Mentor writes nothing.** Mentor verification that needs a write (a build, a test run that
   emits caches, an experiment) is delegated to the Worker as a bounded request, or declared
   unverifiable. Acceptance evidence: `git status` shows only Worker-attributable changes.
3. **Checkpoints block.** The four checkpoints below are hard stops: the Worker does not proceed
   past one until the Mentor's reply for that checkpoint arrives. There is no "assume consent"
   path.
4. **Two-round stop-loss.** Per checkpoint, at most two Worker↔Mentor exchanges. Unresolved after
   two rounds → the Mentor outputs a concise blockage summary for the human and both roles wait;
   the human may interject in either TUI. No third autonomous round, no silent
   timeout-and-continue.
5. **No delivery claims.** Neither role declares push, merge, deploy, restart, issue closure, or
   task completion. Delivery stays with [worktree-delivery](../worktree-delivery/SKILL.md) under
   its own authorization; a Mentor `go` at Pre-Delivery is review clearance, not merge approval.

## 2. The four fixed checkpoints

| # | Checkpoint | Worker blocks when | Mentor reviews |
| --- | --- | --- | --- |
| 1 | **Plan Gate** | Before the first edit of the task | Proposed plan: files to touch, approach, test plan, explicit out-of-scope |
| 2 | **Milestone** | At each agreed milestone boundary (compile-clean unit; before commit if commits are in scope) | `git status` / `diff --stat` / bounded diff excerpt, test evidence pointer, plan-vs-actual drift |
| 3 | **Stuck / Scope Drift** | The same error or test has failed twice in a row, the Worker is otherwise blocked, or actual scope diverges from the approved plan (including needing files outside the approved list) | Evidence bundle: minimal repro output, bounded command output, `file:line` refs, what was tried, options |
| 4 | **Pre-Delivery** | Before any delivery step | Full change summary, tests run + results, clean-tree statement, residual risks |

For Auto Evolve, the Worker must include the read-only `check-archive` result for
`verification.json` at Pre-Delivery. The Mentor checks the result against the final HEAD
and archive, or directly validates the records, effective results and log hashes.
Any settlement blocker requires `revise`. Unverified evidence cannot receive `go`.

Checkpoint cadence (what counts as a milestone, whether commits happen mid-task) is fixed at
Plan Gate and recorded in the plan; it does not change silently afterwards.

## 3. Message contract

Every checkpoint message carries, in order:

1. `checkpoint:<name>` tag (`plan-gate`, `milestone`, `stuck-scope`, `pre-delivery`) so the
   receiver can route without parsing prose;
2. a bounded payload — structured fields and excerpts, never a full-screen log dump (see
   [worker.md §3](references/worker.md) for the size limits);
3. for Milestone and Pre-Delivery, the `git status --porcelain` output and `diff --stat` so the
   Mentor can verify the single-writer invariant from bytes, not from the Worker's claim.

Mentor replies use a fixed verdict line first: `verdict: go | revise | stop | escalate`, then
reasons and required changes. `revise` must name the concrete change; `stop` ends the attempt;
`escalate` hands the question to the human (§4). The reply body also carries the
`checkpoint: <name>` line so the helper can match it to the exchange; `reply --id <msg_id>`
keeps the thread.

## 4. Stop-loss and escalation

- Round counting is per checkpoint: Worker posts → Mentor replies = one round. A `revise` that
  produces a new Worker post starts the next round.
- After two rounds without a `go` (or an explicit human decision relayed through the mailbox),
  the Mentor produces the concise blockage summary — checkpoint, open question, both positions,
  options, recommended next step — which is the handoff to the human; the human may interject in
  either TUI. Both roles then wait through `checkpoint.py await` — the bounded
  `check --wait` form from
  [swarm-orchestration](../swarm-orchestration/SKILL.md) underneath it — never a
  sleep loop (the deterministic
  guard is [sleep-guard](../../docs/design/sleep-guard.md)), never screen-scraping the peer pane.
- A Mentor that cannot verify a claim from read-only evidence says `unverifiable` and names what
  would settle it; it does not guess and it does not ask for write access to "just check".

## 5. What this skill is not

- Not a strict Coordinator path and not a Peer Swarm run: those keep their own startup, grant,
  and lifecycle contracts ([entry paths](../../docs/entry-paths.md) §2).
- Not authorization: reading this skill, a `go` verdict, or a clean Pre-Delivery review grants no
  commit/push/merge/deploy/restart permission. Each keeps its own gate.
- Not a scheduler: there is no automatic wake-up, retry, or budget enforcement beyond the
  two-round cap stated here; deployment policy supplies those if needed.
