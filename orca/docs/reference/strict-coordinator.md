# Strict Coordinator control plane (experimental)

`strict-v1` is an opt-in runtime guard for **new Runs**, implementing the control path
`Operator → business Coordinator → Runtime → Workers`. It is not enabled by default,
does not convert existing Runs, and is not production-ready.

**There is no safe rebind, adoption, or crashed-Coordinator recovery in this version.**
The original live Coordinator can retire a reconciled Run through the bounded protocol
below; settlement alone does not unpin it or release historical Worker protection.
`run-use` is refused, and strict history still disables `orchestration reset` for the
entire database. Authorized strict tasks may use shared or isolated runtime profiles;
a shared profile alone is not a launch blocker. Removing database rows/triggers or downgrading
the server is not a supported recovery procedure.

The workspace skill policy defaults **new supervised Swarms with a separate business
Coordinator** to requiring strict. This is a launch requirement, not a runtime-wide
default: unsupported enforcement/recovery stops that path instead of falling back to
ordinary creation. Ordinary tasks and existing Runs are unchanged. Verify the target
runtime's capabilities, native identity and task impact before launch; profile choice
does not establish recovery support or live host acceptance.

This source change alone does not deploy a server, launch an Agent, migrate a Run, or
change any training Job. Follow the repository's authorization and launch procedures
before using a built runtime.

## Roles and parallel work

| Role | Allowed path in a strict Run | Refused path |
| --- | --- | --- |
| Operator | Send goals/evidence to the Coordinator's `run:<id>` mailbox; inspect explicit Run/Task/inbox state | Direct Worker instructions, Task/Dispatch/gate mutations, or claiming to be the Coordinator via `--from` |
| Pinned Coordinator | Create Tasks, start/dispatch Workers, send typed instructions, answer questions, control Worker lifecycle | Raw Worker terminal input, silent rebind, or taking another Run's Workers |
| Worker | Read its own mailbox; ask/report/reply to its owning Coordinator | Nested control planes, another Worker's mailbox, or direct messages to other Workers/Runs |
| Runtime | Validate native identity, retain receipts, deliver through existing orchestration paths | Treat missing output, timeout, or missing receipt as permission for Operator takeover |

The Coordinator remains the business decision-maker in research, implementation,
training, evaluation, and publication. Operator can actively ask it to reassess ready
work; it need not wait passively for a training Job to finish. Exact platform-operation
delegation is a separate business receipt, not transfer of Worker control.

The guard adds **no global serial scheduler**. Independent Dispatches can coexist:

```text
Operator → Coordinator
               ├─ training path: submitted Job, waiting for evidence
               ├─ research Worker: independent literature/ablation work
               └─ reviewer: check frozen artifacts
```

Keep training inputs frozen; isolate research writes. The Coordinator still enforces
dependencies, file ownership, `max_workers`, budgets, and independent review through the
existing workflow. Worker capacity and external Job capacity are separate limits. This
guard neither supplies those limits nor implements a training-platform scheduler.

## Activation and readback

Before expensive bootstrap work, the **live native Coordinator itself** can run:

```text
orca orchestration strict-caller-check --json
```

This distinct read-only RPC (`orchestration.strictCallerCheck`, capability
`orchestration.strict-caller-check.v1`) uses the same native proof verifier as creation.
It returns a public caller identity/fingerprint and observation time, never the launch
token or its hash, and neither creates nor binds a Run. Pinning this result allows the
workflow to compare the bootstrap process with the process consuming the Operator gate;
the result is not a credential or lease. Creation always rechecks live authority.
An old server refuses the unknown method; never fall back to ordinary creation.

Use Orca's native `terminal create --agent trae --agent-args ...` launch path, not a raw
shell invoking a capture wrapper. Keep that Agent process alive while it waits for the
Operator startup gate and creates the Run from its own tool context. Agent exit retires
launch authority even if the shell/PTY survives. Resuming the same provider UUID from
that shell cannot restore it. The probe does not enable safe recovery or replace task
authorization and launch checks.

The Coordinator must execute creation in its own verified native terminal context,
using the CLI belonging to the target runtime. After launch authorization and the
separate Coordinator startup gate have passed, the new command is:

```text
orca orchestration run-create --strict-coordinator --objective "<authorized objective>" --json
orca orchestration run-show --id <returned-run-id> --json
```

Both receipts expose `coordinatorPolicy: "strict-v1"`. An ordinary Run has no such
policy; absence is not proof of enforcement. `--from` names a caller but does not prove
its identity. The runtime validates the native launch token and pins terminal handle,
pane, process incarnation, launch-token hash, and execution-host scope. Subsequent
control operations must match that pin and the Run's owner/consumer generation.

The flag calls a distinct RPC method, `orchestration.runCreateStrict`. An old server
refuses the unknown method instead of dropping a new optional flag and creating an
unguarded Run. Do not retry without the flag. Existing ordinary Run creation is unchanged.
Use one current runtime process as the database writer; the immutable-policy presence
cache is initialized at database open and updated after strict creation commits.

Only native terminal Coordinators and same-runtime terminal Workers are supported.
Structured-session and federated Worker placement are refused. Same-runtime SSH/WSL
terminals require proof from their execution host; loss of contact is `unverifiable`,
never evidence of `exited`. Do not substitute a local identity for a remote one.

## What is checked

- Unary and streaming RPC entrypoints check strict ownership before compatibility
  recovery, durable replay, and handler invocation. Merely supplying a Run, gate,
  Task, Dispatch, terminal, or mailbox identifier cannot confer authority.
- Direct and group messages validate their resolved recipients before inserting mail
  or waking Workers. A mixed group is refused in full if any recipient is unauthorized.
  Replay keeps its stored recipient metadata and validates it again before re-notifying.
- `terminal.send` and binary-stream input refuse protected Worker input, including
  input from the Coordinator. Use typed `orchestration send/reply/dispatch` instead.
  A before-write callback catches a terminal becoming protected while input was pending.
- Worker start/dispatch revalidate identity after asynchronous discovery/readiness and
  at placement/delivery boundaries. A request already having effects may return a failed
  attempt with residual resources; a refusal is **not** proof that nothing happened.
- A waiting Worker mailbox check validates caller identity again before delivery; a
  changed process cannot keep consuming the old attempt's inbox.
- Run policy and history are immutable in storage. Binding changes are limited to the
  receipted one-way retirement fence. Starting and settled Worker identities remain
  protected until retirement; retirement is gated on settlement and resource release,
  not on a process-exit verdict.

`strict_coordinator_required` means stop the refused path and drive the pinned
Coordinator or inspect evidence. Do not retry as another role, reuse an old handle, or
create a competing Run. Operator monitoring should use explicit `run-show`, `task-list`,
and `inbox`; `check` is caller-bound and may consume/acknowledge mail, so even its peek
form is not an identity-free Operator monitoring API.

If the Coordinator identity changes or becomes unverifiable, stop affected writes,
retain receipts, and report the need for recovery. This experimental version cannot
complete ownership transfer/adoption after identity loss; it deliberately does not guess an
automatic takeover. Receipt absence alone never authorizes a new executor.

## Original-live-Coordinator retirement

The original pinned native identity may call:

```text
orca orchestration run-retire-strict --run <run-id> --generation <observed-generation> --decision <reconciliation-reference> [--accept-residuals <reason>] --json
orca orchestration run-show --id <run-id> --json
```

Retirement is not cancellation. The Coordinator first reconciles business acceptance,
external Jobs and artifacts, settles Tasks/Dispatches/gates/Worker rows, and resolves
uncertain resource operations. Settlement and release state decide the check: unsettled
Tasks or Dispatches, an unresolved Worker row, pending gates, and a terminal release still
`requested`, `releasing` or `unknown` each refuse it, and the refusal names the blockers
and the `nextSteps` that clear them.

A terminal no release covers is a decision the caller has to state, so the first attempt
refuses it as a `resource` blocker naming `worker-list --run <run-id>` and its
`worker-release`. That list is deliberately unfiltered: `--terminal-state retained` is
blind to a `not_requested` row, because `worker-list` derives that row as `reclaimable`,
so filter on it only when you already know which state you hold. Releasing it clears the
refusal; leaving it requires `--accept-residuals "<reason>"`, stored in the receipt as
`residualAcceptance` (`reason`, `acceptedResidualTerminals`) only when something was
actually left, and a blank reason is refused rather than recorded. This is a clearable
acknowledgement, not a hard gate and not a liveness rule: a Run with no residual retires
without the flag, and a live pane behind a settled Dispatch never waits for its process to
exit.

A Worker process that outlives its settled Dispatch does not refuse retirement. Liveness
is recorded, not enforced: the receipt carries `processLiveness` (`live` / `exited` /
`unverifiable` per recorded process incarnation and host scope), `residualTerminals`
(each terminal retirement leaves behind: identity fields, `settlement` (`retained` — a
release or a takeover kept it; `never_released` — no release ever reached it),
`releaseRefusedAfterRetirement` — the `worker-release` invocation it no longer accepts,
with its `code` (`strict_coordinator_required`) and `source` — read-only `nextSteps` and an
`ownerAction`) and `unidentifiedProcesses` (Dispatch/resource rows with no recorded
incarnation or host scope — reported as missing evidence instead of fabricating identity or
blocking the step); do not fabricate identity or delete the attempt. A `live` or
`unverifiable` verdict stays an observation to act on outside retirement. A surviving
surface is released with `worker-release` **before** retirement: the stored retirement
makes the same fence refuse `worker-release` too, so a `residualTerminals` entry is a
record of what was knowingly left behind, never a post-retirement worklist. The top-level
`residualTerminalsSummary` counts `total` / `retained` / `neverReleased`, so a missed
release and a kept one no longer read as the same `false`.

`ownerAction` is the one action left. It names `orca terminal close --terminal <handle>`
run by the orchestration owner outside this Run (or letting the pane's process exit), then
recording that close. Closing is lawful there only because the precondition it states
holds — the Dispatch is settled and the retirement receipt is already stored — so the
settlement a close could otherwise fake has already happened; the entry also says the close
settles nothing, archives nothing, leaves the row's `releaseState` alone, and is never a
release substitute. The prohibition in `recovery-and-cleanup.md` is about the other
direction: a close used **instead of** a release, or one run to make an unreleased row look
settled. Retirement stops no process and checks or fences no external Job state.

No other orchestration mutation or mailbox check may be in flight, including a waiting
check. During inspection, a short runtime-wide gate refuses new writes/checks, including
requests without durable IDs and message replay. Normal dispatches remain parallel
outside retirement. Unknown pending durable receipts conservatively block retirement
across the database because their Run scope is not reliably recorded. Resolve them
through supported recovery, never deletion. Read-only Run/Task/inbox inspection remains
available. The gate does not pause arbitrary renderer, shell or external API operations.

After async host probes, the runtime revalidates caller identity and the full inventory.
One transaction stores an immutable retirement receipt, unbinds the owner, advances
consumer generation, and fences mailbox deliveries. `run-show.strictRetirement` exposes
the receipt, including `externalJobsVerified: false`. Only the original identity may
replay retirement; a repeated retirement reads the same final receipt without further
effects. This does not restore a dead Coordinator or permit a new one to adopt its Run.
On a retired Run, reads (`run-show`, `worker-show`, `worker-list`) still answer and every
orchestration mutation, `worker-release` included, is refused with
`strict_coordinator_required`; a `residualTerminals` entry is the durable record of the
surfaces retirement left behind, with `residualAcceptance` recording why the caller left
them. Every `nextSteps` in this response family is executable only at the moment that
response is produced: the receipt's are read-only because the same transaction stored the
fence, while an unretired refusal may still name `worker-release`. Re-run the refusal
rather than following a saved copy after a later retirement.

The original Coordinator can then create a new Run. Retired Run control and historical
Dispatch addresses remain fenced; released bare Worker panes can host new work. Old
message retries cannot wake those panes. Newly recorded replay metadata carries its
Run scope so later work is not mistaken for the retired attempt; old unscoped receipts
remain conservative. Run, Task, Dispatch, mutation and retirement records are retained.
Strict history continues to prohibit database reset.

## Native controller terminals (`orchestration.controller-launch.v1`)

A Peer controller is a deterministic program, not a TUI agent, so it has no agent hook to
attest its own launch. Without a supported identity such a controller could not legally hold
orchestration caller proof, and the alternatives (a dummy Coordinator LLM, a legacy Run, or a
copied `--from`) are explicitly not supported. The controller launch role exists for that case
and only for it.

```text
orca terminal create --worktree active --controller --command /opt/peer/controller --json
```

`--controller` requires `--command` (an absolute path on a local host), and cannot combine with
`--agent`, `--agent-args`, `--model`, `--effort`, `--backend-variant`, `--shell` or a resume
request: the command is the controlled program, never a managed agent launch. The host mints the
launch secret, injects it as `ORCA_AGENT_LAUNCH_TOKEN` exactly where an agent launch would, and
persists **only its sha256 hash** with the pane identity in the orchestration database. The
secret itself never leaves the controller's environment.

Recovery requires the whole tuple to match the live PTY — same pane, same worktree, same
incarnation, same host scope, same launch-token hash. There is no hook fallback and no cross-
runtime takeover: a restarted runtime on the same PTY re-derives the proof from the durable
registration, which is why this role does not depend on an agent hook. A registration that
exists but no longer matches its live PTY is refused as `controller_identity_unrecoverable`
rather than treated as an ordinary terminal.

Role boundaries, enforced server-side:

| Action | Controller |
| --- | --- |
| `orchestration.strictCallerCheck` | Allowed; reports `role: "controller"` |
| `orchestration.runCreateGranted` | Allowed — required for a controller to create a strict Run |
| `orchestration.runCreateStrict` | Refused with `controller_requires_start_grant` |
| Dispatch assignee | Never — workers are started as new terminals, and a controller is not an agent |
| `grant.maxWorkers` | Not consumed: the slot counts Dispatches, not terminals |
| Agent status / model events | None produced: no agent launch config, token or agent identity |

An execution host advertises `orchestration.controller-launch.v1` only when it can mint, persist
and recover the role; the desktop and headless (`orcad`) hosts share one runtime implementation,
so neither can advertise it alone. The CLI refuses a host that does not advertise it
(`controller_launch_unsupported`) instead of creating a bare shell that can never hold identity.
The capability is separate from `orchestration.strict-caller-check.v1` and is not implied by any
Board/Peer capability.

This role does not add a gate to non-strict `orchestration.runCreate`; that legacy path is not a
supported substitute for a Peer controller's granted Run.

Boundaries: this is a launch role, not a second Run authority. It adds no Run or Dispatch state,
no cross-Run owner, and no automatic rebind. A controller that dies leaves its Run fenced exactly
as any strict Run does; recovery for that case is a separate native permission, not this role.

## Native Peer trial bridge (`orchestration.peer.v1`)

A Peer trial is a scheduled population of Runs, not one Coordinator's loop. Issue #147 adds the
versioned bridge a composer or CLI uses to start, observe and stop one, without either of them
holding a credential or a terminal handle.

```text
orca orchestration peer-launch --request <file> --json
orca orchestration peer-list [--limit <n>] [--cursor <cursor>] --json
orca orchestration peer-status --launch <launch-id> --json
orca orchestration peer-stop --launch <launch-id> --reason <text> --idempotency-key <key> --json
```

RPC: `orchestration.peerLaunch` / `orchestration.peerList` / `orchestration.peerStatus` /
`orchestration.peerStop`; capability `orchestration.peer.v1`, advertised by the same runtime service
the desktop IPC and `orcad` share.
It is separate from `orchestration.board.v1` and `orchestration.controller-launch.v1`, and a host
that does not advertise it is refused by name rather than given a plausible-looking answer.

The launch request is `{ schemaVersion: 1, plan, planSha256, workingDir, archiveDir,
authorization: { refs: [{ path, sha256 }] }, idempotencyKey }`. There is no field for a token, a
model key, a provider path or a terminal handle: the bridge has nowhere to put one, and an unknown
member is `peer_schema_unsupported` rather than a silently stripped field.

- **The plan is fixed and hashed.** `peer-trial-v1` is a closed schema; `planSha256` is computed
  over the canonical JSON, so key order is not part of the plan's identity. The pinned task prompt
  hash and the trial deadline must hold, member ids and seats must be unique, and `maxWorkers` may
  not exceed the planned members.
- **Idempotency is bound to the plan.** The same `idempotencyKey` with the same plan returns the
  same `launchId` and `effectsApplied: false`; the same key with another plan is
  `peer_plan_hash_mismatch`; a plan already launching is `peer_launch_exists`. Every refusal in this
  paragraph happens before a worktree, terminal or plan file exists.
- **The host starts the scheduler, not the caller.** Each pinned authorization file is read and
  must still hash to its pin; exactly one may declare `peerTrialScheduler` with the command, its
  arguments and the control-plane URL/bearer **file**. The scheduler reads that bearer itself, so no
  token travels through the bridge, and a credential-shaped environment name in the policy is
  refused rather than forwarded.
- **Supervision is an OS identity, not a remembered pid.** The scheduler runs in its own process
  group; the bridge records the pid with its `/proc/<pid>/stat` start time and process group, and
  signals the group only after re-identifying it. A pid it cannot prove is `peer_stop_unavailable`
  and nothing is recorded as stopped. A zombie counts as already gone.
- **The host, not a client, owns the launch list.** `peerList` reads the host's
  `peer_trial_launches` rows, newest first, as a bounded page continued by `nextCursor`. A summary
  carries the launch id, plan hash, trial id, launch record state, the frozen plan counts and the
  Board/evaluator configuration — never a working/archive/state directory, scheduler argv or
  authorization ref. Its `state` is the launch record, not the trial's live state, which stays
  `peerStatus`'s projection. Because it is a host fact, a launch started by the CLI or another
  client is visible without a local receipt.
- **Status projects three authorities.** The launch record, the observed scheduler process and the
  Runner journal (`.peer-trial/journal.v1.jsonl`) each carry `source` and `observedAt`. A missing
  journal leaves the trial `unknown` with a gap, a dead scheduler is `exited` and not "finished",
  and a delivered stop with no journal evidence reports `quiescence_unproven`. Counts come from the
  fixed plan, so they cannot drift into an inferred population.
- **Stop accepts, it does not claim quiescence.** `peerStop` returns `state: "stop_requested"` and
  its `acceptedAt`; only `peerStatus` can report the trial actually stopping.

Boundaries: this bridge starts a supervised process and reports what it can prove. It does not
implement Runner scheduling, Board storage or UI, does not read Board events into a trial state,
and does not make deadline enforcement unattended — a strict Run's stop/release without its live
owner is the separate audited operator path below.

## Operator deadline fallback (audited stop/release)

A granted (strict) Run's `worker-stop`/`worker-release` require the **pinned Coordinator's live
proof**. When that process is gone, no host guardian can stop or release its Dispatches, and the
Run stays fenced to a human procedure. Issue #148 adds exactly one narrow, audited replacement:

```text
orca orchestration operator-stop --run <run-id> --dispatch <dispatch-id> \
  --actor <name> --reason <text> [--retry-request <id>] --json
orca orchestration operator-release --run <run-id> --dispatch <dispatch-id> \
  --actor <name> --reason <text> [--retry-request <id>] --json
```

RPC: `orchestration.operatorStop` / `orchestration.operatorRelease`; capability
`orchestration.operator-recovery.v1`, advertised by the same runtime service that serves desktop
IPC and `orcad`. An old host answers `method_not_found`; that is the fail-closed answer, not a
reason to retry with a fabricated identity or as an ordinary Run.

### What it does, and only that

- Scope is **one Run and one of its Dispatches**, both named by the caller. The Dispatch must
  belong to that Run and the Run must carry the strict pin.
- It reuses the owner lifecycle code (`stopWorkerDispatch`, `releaseWorkerDispatch`), so a `stop`
  settles only on positive exit evidence from the terminal close (`ptyKilled`) and a close that
  cannot be proven leaves the Dispatch unsettled with outcome `unknown`. `release` keeps the
  existing release decisions: `retained` for a stopped worker's terminal, `release_pending` /
  `release_unknown` when a close is in doubt. Nothing here may ever report `exited` from absent
  evidence.
- It refuses to stand in for a live owner: when the pinned Coordinator's exact process still holds
  the terminal, the request fails with `operator_owner_live`. The fallback exists for a lost owner,
  not for a busy one.
- It refuses a caller that claims a Run role (`operator_scope_violation`): a Coordinator or a
  Dispatch member has its own path, and a Worker must not gain a second one.
- It refuses what the design keeps owner-only: `orchestration.runRetireStrict`, Board owner actions
  (`boardClose`, `boardRevokeMember`) and any create/dispatch/start call that carries the operator
  scope. Cross-runtime (federated) Dispatches and retired Runs are refused too.

| Code | Meaning |
| --- | --- |
| `operator_audit_required` | `--actor`/`--reason` blank: the request records both, so neither may be empty |
| `operator_scope_violation` | caller claims a Run role, or spent the operator scope on another method |
| `operator_owner_live` | the pinned Coordinator is still the live owner; drive it |
| `operator_run_mismatch` | that Dispatch belongs to a different Run |
| `operator_not_applicable` | ordinary (non granted/strict) Run: use `worker-stop`/`worker-release` |
| `operator_run_retired` | retirement already settled the Run's Dispatches |
| `operator_dispatch_not_found`, `operator_federated_unsupported` | scope cannot be honoured here |

### Audit

Before the first process or release effect, the runtime appends an `intent` row to
`strict_run_operator_actions` with the Run, Dispatch, action, declared actor, declared reason,
observed transport class (`mobile`/`runtime`/`undeclared`), the observed coordinator state
(`lost`) and the mutation request id; it appends the `outcome` row (with the full effect receipt)
when the action returns. Both rows are immutable (SQLite triggers). An `intent` with no `outcome`
is the durable record of an effect the process never got to report: inspect the Dispatch before
retrying, and never delete the row.

The actor and the reason are **declarations**: the runtime records what it was told beside what it
observed. The control-plane bearer is readable by the same OS user, so this is audited role
discipline, not an isolation boundary — the same honesty rule the observer path states.

### What this does not claim

This change adds no deadline timer, no guardian process and no scheduler. A deployment that wants
an unattended deadline still has to run its own timer, and the unsupported faults listed in
[the M0 record](../../../swarm/docs/design/peer-swarm-m0-decisions.md) §6.4 stay unsupported: no
Board revoke/close, no retirement, no owner rebind. Unattended strict-Run deadline enforcement
remains **unproven** until the isolated controller-death fault is verified separately.

## Offline administrator history archival

The Linux independent-Server maintenance entry
`config/scripts/orchestration-history-maintenance.ts` supports explicitly authorized
history erasure without pretending an unknown Worker exited or adopting its authority.
It is not an RPC, an Agent recovery path, or a general `reset --force` option. Ordinary
strict reset and policy-update refusals remain unchanged.

The administrator must capture fresh native status, terminal and Worker inventories,
stop the exact runit service, verify that the application PID from that status is absent,
inventory every historical Dispatch, and explicitly acknowledge
each `unverifiable` verdict. Only settled, local history is supported. A state-pinned,
integrity-checked, durable SQLite backup precedes the transactional deletion. Immutable
audit receipts and Run/Task/Dispatch/terminal/pane/session identity fences survive the
cleanup and later ordinary resets; mutation receipts also survive. Old messages,
including group replay and binary terminal input, cannot resume a quarantined identity.

This operation deletes history, not processes, workspaces, artifacts, external Jobs,
provider conversations, or monitor persistent-stop files. Retained/user-owned resource
records are archived, not released. Root maintenance must be coordinated against other
administrators; the service must remain down throughout inspection and apply. The
entry uses a root-only concurrent-maintenance lock and checks the service state and
that exact PID with signal 0 before backup and transaction commit. It never scans
`/proc` or unrelated processes; only `ESRCH` proves PID absence, while permission errors
or PID reuse block maintenance. Its receipt explicitly records that cleanup
does not prove process exit.

Do not downgrade to a build unaware of the fences after applying cleanup. Keep both
the pre-open database backup and the final content-pinned backup. Restoring a profile
requires a separate offline reconciliation; never restore it over new live work.
See the host operation guide at `remote-server/history-maintenance.md` in the parent
workspace for preparation and command ordering.

## Boundaries and remaining work

This is same-OS-user role discipline, **not a security sandbox against a hostile user**.
It does not universally gate renderer/internal terminal input, terminal close/stop,
filesystem writes, arbitrary shell processes, or direct external service APIs. It does
not establish the Operator and Coordinator as independently authorized human roles;
the separate startup gate must verify that distinction. It cannot prove that
`fin-verl-rsi-coordinator` was loaded or followed, or validate business adoption receipts,
external Job authority, training exclusivity, OS permissions, or user budget sources.

The placement checks are at the calls to terminal/worktree creation, not a distributed
transaction spanning every host-side setup action. A changed identity cannot justify
discarding an attempt's partial effects or reissuing a submission. Server downgrade with
a strict database is unsupported: immutable-binding triggers alone do not teach old
code to enforce messaging rules.

Not every in-flight lifecycle effect is revalidated after every asynchronous wait.
For example, Worker stop checks authority at RPC entry, not at each later host-side
cleanup step. Do not treat these checks as an atomic authorization boundary.

Before production/default rollout, implement auditable fenced rebind/adoption and
crash recovery, precise platform-operation delegation, the remaining input/control paths,
and real runtime/host acceptance tests. Do not describe local tests as a deployed or
end-to-end training fix.

## Local regression coverage

`src/main/runtime/rpc/strict-coordinator*.test.ts` exercise both unary and streaming
RPCs: native-proof refusal, Operator→Coordinator mail, parallel Dispatches, direct and
group bypass, replay, Worker reports/questions, late protection, incarnation/token/host
changes, placement revalidation, and complete terminal `worker-start` handling with
mocked host operations. `strict-coordinator-schema.test.ts` covers migration, restart,
immutable binding, and rollback. Retirement tests additionally cover original identity,
host exit verdicts, quiescence, inventory races, durable replay and released-pane reuse;
schema tests cover v43 upgrade and immutable retirement after restart. The operator fallback
adds `rpc/strict-coordinator-operator-recovery.test.ts` (deterministic refusals, audit rows,
unproven-exit outcomes, replay) and `strict-run-operator-recovery.integration.test.ts` (a real
runtime and database: controller death, stop, release, and an untouched second Run). These are
offline tests, not live Agent execution.

Controller launch has its own offline coverage, and it is the only kind claimed so far:
`orca-runtime-controller-launch-authority.test.ts` (hash-only persistence, restart recovery
from the database with no hook or agent-status row, secret still required, incarnation and
worktree mismatch refusal, retirement fenced by incarnation), `controller-launch-role.test.ts`
(`strictCallerCheck` role, `controller_requires_start_grant`, granted create admitted),
`controller-launch-registration.test.ts` (tuple round-trip, replacement, retire-by-incarnation,
non-hash refusal, unreadable record), `terminal-create-controller-launch-param.test.ts`
(versioned request, unknown member/version refusal, agent-launch exclusivity),
`terminal-controller-launch.test.ts` (capability refusal, reachability, flag validation). No
isolated native runtime, no real controller process and no runtime restart on a live PTY were
exercised; that integration level stays BLOCKED until it is separately authorized.

Validation on 2026-10-22 used `ORCA_BACKGROUND_LAUNCH=1` and Vitest `--maxWorkers=2`:

- Combined database, orchestration methods, strict authority/retirement, mutation
  executor, Run CLI and skill-guidance regression: 149 files / 1325 tests passed.
- Final retirement/schema/CLI/argument/skill-guidance group: 5 files / 110 tests passed,
  including added missing-host-proof and post-probe identity tests. It overlaps the
  preceding group; do not add the counts as unique coverage.
- The session-caller registry suite could not load because the local installation
  lacks `ws`; no passing result is claimed for that suite.
- Changed/new TypeScript lint, formatting, generated RPC catalog, and diff checks passed.
  Full node/CLI typechecks failed with missing dependencies and diagnostics outside the
  changed files; this is not a clean full-project typecheck or production acceptance.
- Both local skill entrypoints passed the skill-creator validator. Installed skill
  copies, remote repository skills and running services were not synchronized.
