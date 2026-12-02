# Separate business Coordinator and strict control

Operator drives the business Coordinator, which owns Task decomposition, Worker
dispatch, decisions and acceptance throughout research, training and evaluation.
Missing output or a Worker-start receipt requires reconciliation, not Operator
takeover. Send goals/evidence to `run:<id>`; monitor via explicit run-show,
task-list, worker-list and inbox. Do not consume its mailbox or send raw Worker
terminal input. Only the Coordinator sends typed Worker instructions.

Independent work remains parallel: after a training submission is reconciled,
that path can wait while the same Coordinator advances unrelated research or
review. Freeze training inputs, isolate writes, and preserve the task's Worker
and external Job capacity/budget limits separately.

## Experimental runtime guard

For an authorized strict task in a shared or isolated profile, the verified native terminal
Coordinator creates a new Run using:

```text
ORCA orchestration run-create --strict-coordinator --objective "<objective>" --json
ORCA orchestration run-show --id <run_id> --json
```

Verify `coordinatorPolicy: "strict-v1"` and the owner/generation. A --from handle
is not identity proof. The distinct RPC fails closed on unsupported servers;
never retry without strict. Ordinary run-create remains unchanged; this does not
convert existing Runs. A task policy that defaults supervised Swarms to strict
must stop when prerequisites are unsupported, not use the generic loop instead.

Only same-runtime terminal Workers are supported, not federated/structured ones.
This guard is experimental and has no safe rebind/adoption or crashed-Coordinator
recovery. Verify runtime capabilities, native identity and task impact before launch;
a shared profile alone is not a blocker. Loss of
identity stops affected writes; another terminal cannot claim ownership through
run-use, copied credentials, a hand-written receipt or a new Run.

## Operator deadline fallback

`worker-stop` and `worker-release` need the pinned Coordinator's live proof, so a
dead Coordinator fences its Run to a human procedure. Issue #148 adds one narrow,
audited replacement you may use only when that owner is gone:

```text
ORCA orchestration operator-stop --run <run_id> --dispatch <dispatch_id> --actor <name> --reason <text> --json
ORCA orchestration operator-release --run <run_id> --dispatch <dispatch_id> --actor <name> --reason <text> --json
```

It covers **one Run and one of its Dispatches**, requires the strict pin, and keeps
the owner semantics: `stop` settles only on a proven terminal exit, and an unproven
close leaves the Dispatch unsettled with outcome `unknown`. `release` keeps the same
decisions as `worker-release` — a stopped worker's terminal stays `retained`, and a
doubtful close reports `release_pending` / `release_unknown`.

It refuses to replace a live owner (`operator_owner_live`), refuses a caller that
claims a Run role (`operator_scope_violation`), and cannot retire a Run, close or
revoke a Board, or create/dispatch work — carrying the operator scope on those calls
is refused with `operator_scope_violation`. Ordinary Runs use the normal verbs
(`operator_not_applicable`), retired Runs accept neither action
(`operator_run_retired`), and remote/federated Dispatches are out of scope.

Every admitted call appends who asked, why, the observed owner state and the effect
outcome to an immutable audit before and after the action. Both values are
declarations recorded beside what the runtime observed; same-user role discipline,
not a security boundary.

This adds no timer and no guardian. Unattended deadline enforcement stays unproven
until the controller-death fault is verified on isolated resources; a deployment's
own timer only makes the fallback usable, it does not make the claim.

## Original-Coordinator retirement

After business and external Job reconciliation, the original live Coordinator
may retire the Run. Settlement and resource release decide it, not process
death: settle every Task and Dispatch (`completed`/`failed`, `circuit_broken`),
resolve pending gates and requests, and finish resource operations so no
terminal release is still `requested`, `releasing` or `unknown`. Any unsettled
Task, Dispatch, Worker row (`start_unknown` / `stop_unknown` / `ready` /
`stopping`, with `worker-stop` / `worker-abandon` as its steps), gate or release
still refuses retirement, and the refusal names each blocker plus the
`nextSteps` that clear it.

A leftover terminal is then a decision, not an accident, so retirement will not
leave one behind silently. Any surface with no release behind it refuses the
first attempt as a `resource` blocker naming `worker-list --run <id>` and its
`worker-release`; that list is unfiltered on purpose, because
`--terminal-state retained` misses the `not_requested` rows that list as
`reclaimable`. The same Run retires once you release it or say why it stays:

```text
ORCA orchestration run-retire-strict --run <run_id> --generation <observed_generation> --decision <reconciliation_reference> --accept-residuals "<why the surface stays>" --json
```

The reason is stored in the receipt as `residualAcceptance` (`reason`,
`acceptedResidualTerminals`) when something was actually left behind, and a
blank reason is refused instead of being recorded. This is a clearable
acknowledgement by the caller,
not a new hard gate and not a liveness rule: a Run with no residual retires
without the flag, and a live pane behind a settled Dispatch never waits for a
process to exit.

A Worker process that outlives its settled Dispatch does not block retirement;
it can no longer act on the Run, and retirement performs no process action, so it
cannot be gated on one it cannot take. Process liveness is an observation the
receipt records — `processLiveness` (`live` / `exited` / `unverifiable` per
recorded process), `residualTerminals` (each terminal retirement leaves behind,
with the reclaim command the fence now refuses — evidence, never advice) and
`unidentifiedProcesses` (rows with no recorded process incarnation or host
scope, reported rather than treated as missing evidence) and a de-duplicated
`nextSteps`. `live` and `unverifiable` are recorded, never resolved: they are
not a reason to refuse, and a surviving pane is not permission to type into it.

Release those terminals **before** you retire: `worker-release` is
Coordinator-scoped, so once the retirement receipt is stored the fence refuses
it like any other mutation on that Run (see below). `terminal close` is never a
substitute for release, and a retirement receipt is not a release: it neither
closes a terminal nor proves one was closed. No other orchestration call
(including a waiting check) may be in flight, and a pending mutation receipt
blocks retirement — the refusal names its `request_id`, so read it with
`request-show` instead of deleting rows. The retirement check temporarily refuses
new orchestration writes across the runtime; it does not serialize ordinary work.

Read the stored receipt (`run-show.strictRetirement`) as a record, not a
worklist. After retirement the reads still answer — `run-show`,
`worker-show --dispatch`, `worker-list --run` — and every orchestration mutation
is refused with `strict_coordinator_required`, `worker-release` included. Each
`residualTerminals` entry keeps its identity fields (`dispatchId`, `resourceId`,
`terminalHandle`, `releaseState`, `retainedReason`) and adds:

- `releaseRefusedAfterRetirement` — `method` (`orchestration.workerRelease`),
  the exact `command`, the `code` it now answers (`strict_coordinator_required`),
  the `source` that rejects it, and a `reason`. Evidence of the refusal, never a
  step to run.
- `nextSteps` — read-only (`worker-show`, `worker-list`), the only calls left
  that answer. The flat top-level `nextSteps` is a de-duplicated summary of
  these; each entry's own list is complete.
- `settlement` — `retained` (a release ran, or a takeover was recorded, and it
  kept the pane) or `never_released` (no release ever reached it: a
  `not_requested` row, or a Worker row with no resource row, reported as
  `releaseState: unrecorded`). Same fence, different record.
- `ownerAction` — the one physical stop left, for the orchestration owner, taken
  outside this Run: `orca terminal close --terminal <handle>` (or let the pane's
  process exit), then record that close in the Run's own notes. It states the
  precondition that makes this lawful — the Dispatch is settled and this receipt
  is already stored, so a close can no longer manufacture a settlement — and
  that the close settles nothing: it archives no output, the row keeps its
  `releaseState`, and it is never a release substitute.

Every `nextSteps` in this response family, like every blocker `nextSteps`, is
executable at the moment the response is produced and only then: the receipt's
list is read-only because the same transaction stored the fence, while an
unretired refusal may name `worker-release`. Re-run the refusal rather than
following a saved copy after a later retirement.

The receipt also carries `residualTerminalsSummary` at the top level — `total`,
`retained`, `neverReleased`. Nothing left behind is `total: 0`; a leftover says
which kind it is, so a missed release (`neverReleased`) no longer reads the same
as a kept one (`retained`).

```text
ORCA orchestration run-retire-strict --run <run_id> --generation <observed_generation> --decision <reconciliation_reference> --json
ORCA orchestration run-show --id <run_id> --json
```

Retirement atomically stores its receipt, unbinds the owner and advances the
consumer generation. History remains inspectable but cannot be reactivated or
settled any further: the stored retirement makes the strict fence refuse every
orchestration mutation on this Run, `worker-release` included, for the pinned
Coordinator as much as for anyone else. The Coordinator can create a new Run,
and this Run's Worker panes leave the strict raw-input fence whether or not
their process outlived the Run. A surface still listed under `residualTerminals`
is therefore a record of what retirement knowingly left behind, not a worklist:
its entry labels the `worker-release` command as refused
(`strict_coordinator_required`) in `releaseRefusedAfterRetirement` instead of
offering it, and its `ownerAction` names the one action left: the orchestration
owner closing that pane (`orca terminal close --terminal <handle>`, or letting
its process exit) and recording it. Closing it there cannot be the thing
"never substitute `terminal close`" forbids, because the settlement a close
could fake has already happened: the Dispatch is settled, the retirement
receipt is stored, the archive capture is frozen, and the row keeps the
`releaseState` it had. It is still not permission to close a surface you could
release, and never a shortcut for an unfinished `requested` / `unknown`
release. The same original identity can retrieve the retirement receipt after
a lost response; use request-show / the same retry-request when available.
Unknown requests in the database conservatively block retirement, even if their
Run scope is unavailable. Do not delete them to bypass the check.

This operation neither stops processes nor verifies external Jobs. It is not
adoption or business acceptance. Strict history still blocks database reset.
Renderer/internal input, direct external APIs and arbitrary shell processes are
not universally guarded; this is same-user role discipline, not a hostile-user
security boundary. Production rollout still needs safe recovery and live host
acceptance. Skill text and local tests are not deployment evidence.
