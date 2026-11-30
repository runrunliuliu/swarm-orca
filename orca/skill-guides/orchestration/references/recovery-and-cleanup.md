# Recovery and cleanup

Load this reference only after a failed/stopped/unknown attempt, explicit retry
decision, stop/abandon request, retention request, or uncertain release.

For a strict Run or a separate business Coordinator, first read
`references/strict-coordinator.md`. Generic recovery below does not permit
Operator takeover, raw Worker input, or rebind of a strict Run.

| Proven state            | Safe action                                                        |
| ----------------------- | ------------------------------------------------------------------ |
| `ready` or active       | Keep waiting; optionally read bounded output                       |
| `failed` or `stopped`   | Start a replacement with `--retry-of`; repeat placement explicitly |
| `outcome_unknown`       | Inspect, then choose `worker-stop` or explicit `worker-abandon`    |
| Accepted `worker_done`  | Reuse, retain, or release                                          |
| Remote contact lost     | Preserve `unverifiable`; do not stop or retry from absence alone   |
| `unverifiable` liveness | Keep waiting or inspect; never stop, abandon, retry, or release    |
| Proven `exited` agent   | Enumerate with `worker-list`; follow its `nextAction`              |

## Inspect before acting

```text
ORCA orchestration worker-list --run <run_id> --json
ORCA orchestration worker-list --run <run_id> --include-remote --json
ORCA orchestration worker-show --dispatch <dispatch_id> --json
ORCA orchestration worker-read --dispatch <dispatch_id> --limit 50 --json
```

`worker-list` is the enumerating command and the authority on agent liveness:
each row carries `projection.liveness`, `projection.attention.categories`,
`projection.attention.requiresAction`, and a literal `projection.nextAction`
argv to run. Always scope it with `--run <run_id>`; an unscoped list reports
every Dispatch this runtime has ever recorded and buries the live ones.
`worker-show`'s `observation.status` is PTY liveness only, so a `live` terminal
whose agent died at a trust prompt still reads `live` there.

When the two disagree, the fleet verdict decides — unless the fleet row is
`unverifiable` for a reason that names a gap on this client rather than a fact
about the worker. `missing_status`, `host_unavailable`, and
`capability_unsupported` are such gaps: the first means this runtime holds no
status row, the second that it could not ask the execution host at all, and the
third that a stale peer answered but lacks the fleet-snapshot capability.
Against any of them, a `worker-show` verdict sourced from the execution host is
the better evidence and outranks the row. Only `host_unavailable` is contact
loss; the other two mean the host was never asked or answered without the
capability.

This never promotes absence. `unverifiable` from either command still authorizes
nothing — only a positive `live` or `exited` verdict does.

A worker started with `--on <environment>` reads `unverifiable` until you
enumerate with `--include-remote`, which asks its execution host for the
verdict. Rows come newest first and past 100 the response pages, so follow
`page.nextCursor` with `--cursor <value>` until `page.hasMore` is false.

## Stall needs positive evidence

Leave the wait only on positive proof the agent stopped: `exited` liveness, the
worker's own observation of process exit, or a transcript whose final agent turn
sent no `worker_done`. Only then choose `worker-stop` or `worker-abandon`.

`unverifiable` is always absence — `missing_status`, `stale_status`,
`restored_unconfirmed`, or a remote worker with no connection — and a null
`agentWait` or an unchanged `worker-read` tail is that same absence seen again.
Absence never authorizes stop, abandon, retry, or release: keep waiting, or
inspect until you hold one of the positive signals above. A `nextAction` that
names an inspecting command is asking for evidence, not for cleanup.

`worker-read --source auto` uses a proven provider transcript when available and
otherwise returns bounded terminal output with a typed `fallbackReason`.
Continue with its top-level cursor, which is pinned to that source. If Orca
reports `source_changed`, restart without the old cursor. A bounded initial
transcript tail can return an EOF cursor that follows only newly appended records;
read `contentComplete`, `clipping`, and `warnings` before assuming omitted older
records are pageable. Never guess a provider session ID, transcript path, or
remote terminal handle.

## Was the mutation applied?

When a mutation's response was lost and named no Dispatch, do not replay blind.
Every orchestration mutation accepts `--retry-request <id>`, which reuses one
operation identity so Orca can replay, join, or recover it instead of starting a
duplicate. Ask what happened first:

```text
ORCA orchestration request-show --request <request_id> --json
```

`completed` means the mutation already took effect; read its recorded receipt
instead of rerunning. `pending` means the original mutation is still running or
Orca restarted before recording its outcome; replay the original command with
`--retry-request <request_id>`. `absent` means this runtime holds no receipt
under your caller identity — that is not proof nothing happened, so inspect the
affected Task, Dispatch, and terminal before deciding whether to retry.

When a worker's terminal accepted input but the submit is unconfirmed, use
`terminal send --wait-submit <seconds>`: it observes the accepted prompt for that
long and, on timeout, returns the input-accepted receipt without resending.

## Refused starts

`dispatch` and `worker-start` refuse the following preflight cases with a stable
`error.code`; read it before choosing a recovery, and treat `error.data.nextSteps`
as the exact recovery text. Older hosts may omit `data`, so treat every field as
optional.

| Code                 | Meaning                                                                                                               | Recovery                                                                                                                       |
| -------------------- | --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `task_not_found`     | No Task with that id, or not in the bound Run (`data.taskId`, `data.runId`)                                           | Check `task-list --json`; create the Task with `task-create` if it does not exist                                              |
| `task_not_startable` | Task cannot start now: not `ready`, or invalid `--retry-of` (`data.status`, `data.unmetDependencies`, `data.retryOf`) | Wait for running dependencies with `check --wait`; retry or unblock failed ones; inspect `dispatch-show` if already dispatched |
| `inject_rejected`    | `--inject` refused because no recognized agent runs in the target (`data.terminal`, `data.reason`)                    | Start a recognized agent there or pick another terminal; or dispatch without `--inject` and use `terminal send`                |
| `runtime_error`      | Any other failure, including a target terminal that already owns an active Dispatch                                   | Read the message, inspect state, and do not retry unchanged                                                                    |

## Retry, stop, and abandon

Retry only a positively proven failed or stopped attempt. Name the failed Task
with `--task`, since `--spec` creates a new one. Placement is never silently
inherited:

```text
ORCA orchestration worker-start --task <task_id> --retry-of <dispatch_id> --worktree <explicit_placement> --agent <agent> --json
```

After three consecutive failures for one Task, its dispatch context
circuit-breaks and the Task is failed. Do not route around that boundary with a
new Run or an unrelated Dispatch.

For `outcome_unknown`, inspect first, then make an explicit choice:

```text
ORCA orchestration worker-stop --dispatch <dispatch_id> --json
ORCA orchestration worker-abandon --dispatch <dispatch_id> --json
```

`worker-stop` closes only the exact proven supervised agent terminal. It never
deletes the worktree, setup terminal, configured tabs, or unrelated processes.
`worker-abandon` fences orchestration while accepting that resources may remain
live; it performs no remote, process, or filesystem action. When it settles a
worker, it retains an owned terminal by the same rule as `worker-retain`, so Orca
stops owing its release; a release already committed (`releasing`,
`release_unknown`) is left as it is. An already-settled worker is left untouched.

To cancel a Task, settle its worker with `worker-stop` or `worker-abandon`, then
record the reason. A cancelled Task is `failed`, so its dependents stay blocked
until a `--retry-of` replacement completes it:

```text
ORCA orchestration task-update --id <task_id> --status failed --result cancelled --json
```

## Retain and release

```text
ORCA orchestration worker-retain --dispatch <dispatch_id> --json
ORCA orchestration worker-release --dispatch <dispatch_id> --json
```

Retain only when the user explicitly wants the settled terminal kept live.
Release works after succeeded and failed reports, archives readable output, and
closes only the exact terminal owned by that settled Dispatch. Replays may call
release again safely. Reused, pre-existing, setup, coordinator, active,
user-taken-over, and unproven terminals are retained. A terminal that was never
placed in a tab is not a takeover: see
[settled but undiscoverable terminals](#settled-but-undiscoverable-terminals).

A `worker-start` that failed before its agent was ready still owns the terminal
it created. Its receipt names `worker-release`, and `worker-list` reports that
row as `reclaimable`; release it there rather than closing the terminal by hand.

Never release because of timeout, TUI idle, heartbeat, status, question,
escalation, or stale/rejected completion. If the receipt says `release_pending`
or `release_unknown`, follow its exact recovery action. Never substitute
`terminal close`.

## Settled but undiscoverable terminals

A settled Dispatch can still own a terminal no renderer ever put in a tab, so
nobody can see it and `terminal focus` cannot reach it. That is a surface fact,
not a user takeover, and it has a lawful path — reading it as a takeover is what
left a settled strict Run refusing retirement while `worker-list
--terminal-state reclaimable` reported no rows to act on.

Read the record before choosing a command:

```text
ORCA orchestration worker-show --dispatch <dispatch_id> --json
```

- `worker.effects[]` — the terminal effect carries `discovery` only when creation
  could not place the terminal in a tab: `discoverable: false`, a machine-readable
  `reason` (`no_renderer`, `renderer_unavailable`, `renderer_timeout`,
  `renderer_rejected`), a renderer-independent `closeCommand`, and `focusCommand`
  only when a renderer can still adopt the tab (a `no_renderer` host withholds
  it). Its absence means the tab was adopted normally. The `worker-start` receipt
  carries the same block inside its own `effects[]`, and repeats it as prose in
  `warning` under `Reason code: <reason>`; the durable copy is the recorded
  effect, not the sentence.
- `terminalResource.retainedReason` — `background_surface` names this case and is
  never `user_takeover`. `user_takeover` is reported only for a pane a human
  actually drove; `identity_unproven`, `external_terminal`, `legacy_ambiguous`,
  `ownership_transferred` and `federation_unsupported` each mean something
  different (see their own `recovery` text).
- A `worker-release` receipt adds `reason` and `recovery`: `recovery` is the
  reason-specific text to follow, and `processAction: none` in a `retained`
  receipt means nothing was closed — not that nothing is left to do.

Then act, in this order:

1. `ORCA orchestration worker-release --dispatch <dispatch_id> --json` — the
   regular entrance, and the only one that archives output and settles the row.
   A `background_surface` row is releasable: release keeps its authority and
   closes the terminal.
2. If the receipt is `release_unknown`, retry with a fresh request ID (omit
   `--retry-request`, let the CLI generate one); reusing the prior ID only
   replays the same receipt. `release_pending` means wait for the release
   already in flight, not start a second one.
3. A row that recorded this surface as a takeover before the reachability check
   existed is cleared by settling and releasing its Dispatch, not by trusting
   the older label.

Those three steps are the whole procedure: `worker-release` is the only entrance
that settles the row and archives output, and `discovery.closeCommand`
(`ORCA terminal close --terminal <handle>`) is not one of them. A
`user_takeover` / `user_takeover_adopted` row is never a candidate for the
release this procedure performs — the pane belongs to a human, so follow its
`recovery` text: close the pane yourself
in Orca (or let its process exit), or, when the row also says the surface was
never discoverable, report the Dispatch to the orchestration owner instead of
closing anything. A `background_surface` row is releasable (step 1), and the
retry its `recovery` text names is step 2; the `release_unknown` receipt says the
same in its own text: _Never substitute a broad terminal close._ When a process
really must be stopped and no release can prove it, that is an owner decision
taken outside this procedure — not a settlement, and not something this
reference licenses.

The close is never a settlement and never a release substitute. Run against a
row whose release state stays `requested` or `unknown`, it leaves the Run
exactly as blocked as before and destroys the evidence that the terminal
existed; run against a `retained` row it unblocks nothing either, because such a
row still has to be accepted at retirement. Never close a terminal to make a
Dispatch look released.

Read that prohibition precisely, because it forbids one direction only. It
forbids a close used **instead of** a release — the close that makes an
unreleased row look settled. It does not forbid stopping a pane the record
already accounts for: once the Dispatch is settled, the archive capture is
frozen, and the row and the receipt state why the surface stayed
(`retained`, `background_surface`, a takeover, …), the settlement a close could
have faked has already happened, so closing that pane fabricates nothing. The
row keeps its `releaseState`, the close releases and archives nothing, and it is
registered on the Run. On a strict Run that distinction is written into the
retirement receipt's `ownerAction`, which names
`orca terminal close --terminal <handle>` as the owner's action and says that it
settles nothing. Outside that situation the prohibition stands unchanged: a
surface you could still release is not a close candidate, and a close never
clears an unfinished (`requested` / `releasing` / `unknown`) release.

### Strict Runs have no rebind

The fence on a `strict-v1` Run is the pinned original Coordinator's identity
(terminal, pane key, process incarnation, launch token and host scope, plus the
Run's `coordinator_handle` and `consumer_generation === 1`), re-proven live on
**every** orchestration mutation, not only on retirement. There is no official
rebind, adoption or crashed-Coordinator recovery: another terminal cannot claim
the Run through `run-use`, a copied credential, a hand-written receipt or a new
Run.

The only official way out is the original live Coordinator session, and it ends
at retirement: `worker-release` is Coordinator-scoped exactly like every other
mutation, so only the pinned Coordinator can call it and only while the Run is
unretired. Release every surface you still care about **before** retiring; once
the Run is retired, no orchestration mutation on it is accepted — not by the
Operator, not by the unbanned original Coordinator — and every one of them
answers `strict_coordinator_required`. Reads (`run-show`, `worker-show`,
`worker-list`) still answer, which is why they are the only steps a retirement
receipt still offers.

When that session is gone, do not fabricate one: treat the Run as closed
history and start a new Run from a new Coordinator session rather than reviving
it. Strict history still blocks `orchestration reset` whether or not the Run is
retired, retirement does not stop processes, and any surface it could not reach
stays listed in its `residualTerminals` as a record of what was knowingly left
behind — not as a to-do list of commands that would still work. Read one entry
with `worker-show --dispatch <dispatch_id> --json` (a read, so it runs):
`releaseRefusedAfterRetirement` holds the `worker-release` invocation that no
longer runs, with the `code` (`strict_coordinator_required`) and the `source`
that rejects it; its `nextSteps` are the read-only pair above; and its
`ownerAction` names the action still open to an orchestration owner —
`orca terminal close --terminal <handle>` (or letting its process exit), then
recording that close — with the precondition that makes it lawful (the Dispatch
is settled and the receipt is already stored) and the statement that it settles
nothing and is never a release substitute. `settlement` says which leftover this
is, `retained` or `never_released`, and the receipt's top-level
`residualTerminalsSummary` counts both (`total`, `retained`, `neverReleased`)
instead of collapsing them into one `false`. A retirement taken with a leftover
also stores `residualAcceptance` (`reason`, `acceptedResidualTerminals`), so the
decision to leave it is auditable; a Run with nothing left stores `null` there
however the flag was passed. Retirement asks for that acknowledgement —
`--accept-residuals "<why the surface stays>"` — rather than leaving a pane
behind silently; releasing it first, or accepting it, both clear the refusal, so
nothing waits on a process. `terminal close` remains no release substitute: it
settles nothing, and a `retained` row it closes stays retained.

`orchestration reset` is destructive recovery. Do not run it during active
coordination unless the user explicitly abandons that state.
