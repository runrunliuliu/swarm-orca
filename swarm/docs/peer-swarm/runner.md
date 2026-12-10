# Peer Runner: plan, scheduling, recovery and archive (D4 / issue #139)

> **Status:** implemented and tested at the **D** level (deterministic, offline) only. The **I**
> (isolated native integration) and **L** (real Agent) rows are `NOT_RUN` in this delivery: no
> controller terminal was created, no Run was dispatched, no native owner lifecycle was exercised
> and no trial was deployed. Passing the modules named in §11 proves the asserted scheduling,
> teardown and archive logic; it is not a lifecycle acceptance result. Operational use needs the
> separate authorization described in [peer-swarm-board.md](../design/peer-swarm-board.md) §6.

The controlled pilot that runs on this Runner (issue #144, alias E1: N-member Board team vs
best-of-N independent Workers) is pre-registered in
[experiment-e1-prereg.md](experiment-e1-prereg.md). That record fixes the arms, the statistical
unit and the analysis rule before any trial, and it authorizes no run either: unfilled
placeholders, calibration, the isolation tier and the budget/deadline inputs stay blocking.

Scope: `swarm/peer_swarm/` plus the three entries `swarm/peer_runner.py` (scheduler),
`swarm/peer_controller.py` (one per Run) and `swarm/peer_evaluator.py` (the Worker-facing submit
entry, [evaluator §2.0](evaluator.md)). The Runner consumes only the frozen native verbs
(`orchestration.peer.v1` from #147, M0 §3's lifecycle table, N3's audited operator fallback); it adds
no TypeScript authority, no second identity and no Board implementation.

## 1. Who does what

| Party | Identity | May do | May not do |
| --- | --- | --- | --- |
| `orchestration.peerLaunch` (native bridge) | control plane | validate the plan, write `plan.v1.json`, start the supervised scheduler, record launches/stops | schedule waves, own a Run, touch Board state |
| scheduler (`peer_runner.py`) | none | reserve whole teams, create a controller terminal, write slot assignments/intents, read native objects, export the Board, capture evidence, archive | create a Run, dispatch/stop/release a Worker, revoke/close a Board, retire a Run |
| controller (`peer_controller.py`, one per Run) | the pinned coordinator proof in its own controller terminal | the M0 §3 table: `run-create --grant`, `worker-start`, `check`, `worker-stop`, `worker-release`, `board-revoke-member`/`board-close`, `run-retire-strict` | any scheduling decision, research choice, posting to the Board, model call, a second Run |
| evaluator (optional, D5) | trusted service | `cutoff`, `drain`, `select`, `freeze_selection`, `record_hidden`, `archive_summary`, `register_trial`/`bind_run` (driven by the scheduler) | choose candidates from hidden scores or extend research time |
| Worker (`peer_evaluator.py`, optional) | the member's own UID | `submit`, `status`, `result` for itself, through the binding its Run owner wrote | any controller verb, another member's submission, a cutoff decision |

The scheduler never "borrows" the controller's credential: the controller program is started by
`orca terminal create --controller`, which mints the identity into that PTY only.

## 2. Inputs the scheduler receives

The frozen bridge argv is exactly:

```text
<scheduler command> ...args --launch-id <id> --plan <plan.v1.json> \
  --state-dir <workingDir>/.peer-trial \
  [--control-plane-url <url> --bearer-file <path> | --native-control-plane]
```

The two control-plane forms are mutually exclusive, and a URL without its bearer (or the reverse)
is a refused argv. `--native-control-plane` says the Runner's native calls go through this
execution host's own version-matched `orca` CLI, which is already what `plan.runtime.cli` names; it
records `{"transport": "orca-cli"}` in the journal and summary instead of inventing a URL. The
URL/bearer form is unchanged for deployments whose pinned scheduler policy still supplies one.

Two inputs are **not** in that argv, and this implementation does not guess them:

| Input | Where it comes from | Behaviour when absent |
| --- | --- | --- |
| working directory | `parent(state-dir)` (the bridge always writes `stateDir = workingDir/.peer-trial`) | — |
| archive root | the versioned handoff: `--archive-root` plus `launch-manifest.v2.json` in the state directory (both written by the bridge when the pinned scheduler policy says `inputSchema: 2`); otherwise the legacy `--archive-dir` or `PEER_TRIAL_ARCHIVE_DIR` | refuse `peer_archive_unconfigured` / `peer_archive_manifest_missing` / `peer_archive_mismatch` before any effect |
| usage binding (optional) | `PEER_TRIAL_USAGE_BINDING`, `PEER_TRIAL_USAGE_BINDING_SHA256`, `PEER_TRIAL_RUNTIME_ID`, `PEER_TRIAL_USAGE_PROVIDER` | usage is `unknown` with a gap; never `0` |
| runtime locators (non-credential) | the bridge injects the host's own: `XDG_CONFIG_HOME`/`XDG_DATA_HOME`/`ORCA_USER_DATA` as the host has them, and `ORCA_USER_DATA_PATH` bound to the host's data root (`app.getPath('userData')`) | — ; a child `orca` call resolves the runtime the launch came from instead of exiting `runtime_unavailable`. Credential-shaped names stay refused by the policy check |
| evaluator handle (optional, D7) | `PEER_TRIAL_EVALUATOR_ROOT` + `PEER_TRIAL_EVALUATOR_CONFIG`; the adapter is resolved from the plan's `evaluator.adapter`/`version`, and the config must hash to the plan's `evaluator.configSha256` | the trial still runs and `evaluation` is absent with an `evaluator_unconfigured` gap — never a fabricated score |
| Orca CLI | `plan.runtime.cli` (an executable name on `PATH`, never a path) | refuse `peer_plan_invalid` |

**Archive handoff (resolved for `inputSchema: 2`, #168).** The frozen `peerLaunch` request carries
`archiveDir`, and the frozen `peer-trial-v1` argv does not pass it. Rather than change that argv for
every deployment, the pinned scheduler policy may declare `peerTrialScheduler.inputSchema: 2`; the
bridge then writes `launch-manifest.v2.json` next to the plan (launch id, plan hash, working
directory, archive root) and appends `--archive-root <approved>`. The Runner requires the manifest,
recomputes the plan hash, and refuses when the manifest, the flag and `PEER_TRIAL_ARCHIVE_DIR` do
not all name the same directory — the environment may never replace the approved value. The verified
handoff is recorded in the journal and the summary as `archiveHandoff`. `inputSchema: 1` keeps the
old argv and the old environment fallback, and the task-level compose entry refuses it
(`scheduler_handoff_unsupported`) instead of launching through it. The M0 record is
[`peer-task-launch/m0-contracts.md`](../design/peer-task-launch/m0-contracts.md) §6; the tests are
`orca/src/main/runtime/rpc/methods/orchestration/peer/peer-supervisor-handoff.test.ts` and
`tests/core/test_peer_runner_archive_handoff.py`. When the URL/bearer form is used they are validated (owned, `0600`, non-empty) and only a
fingerprint is recorded: this implementation's native transport is the version-matched `orca` CLI on
the execution host, not a direct bearer-authenticated HTTP transport. `--native-control-plane`
states that transport directly, so a policy can omit a URL and bearer file it never used.

The scheduler has one timing input of its own: `--worktree-ready-timeout` (default 300 s) bounds how
long provisioning waits for Orca to index the worktrees it just created. The provisioning step is
bounded by that budget plus `--capture-timeout`; bounding it by the capture timeout alone would
abandon a healthy readiness wait (issue #173). Both budgets must be finite and positive — a NaN or
infinite timeout would never expire — and invalid values are refused as
`peer_provision_unavailable` instead of becoming a silent loop.

Every refusal is printed as one JSON line to **both** stdout and stderr, and the bridge appends both
of the scheduler's streams to `<stateDir>/scheduler.log`. `orchestration.peerStatus` reads the last
line back: a refusal that happened before the first journal record becomes a `scheduler_refused`
gap with its code and details, instead of an `unknown` state that reads as a hang. The log is a
diagnostic — the trial state stays the journal's answer.

A refused argument vector is a refusal too: a policy `args` entry the entry does not accept, or a
missing frozen flag, is reported as `peer_argv_invalid` on both streams with exit status `2` (what
argparse itself would use) instead of its unclassified usage text. `--help` stays an ordinary exit
`0` printed to stdout and is never reported as a failure. A plan document that is not JSON or not
UTF-8 is likewise a refusal (`peer_plan_invalid`, `field=planFile`, `reason=not_json`/`not_utf8`)
rather than a traceback; only those two expected parse failures are converted, so a defect in the
Runner still crashes instead of being blamed on the input.

The log and the response are different audiences. `scheduler.log` is local (`0600`) and keeps the
Runner's own message under `diagnostic`, including whatever it quotes; the `scheduler_refused` gap
across RPC carries only an enumerated code plus the fields `code`, `field`, `reason`, `state`,
`stage`, `computed`, `memberId`, `slotId`, and only when the value is identifier-shaped (≤64
characters, no spaces, no path). A bare string `details`, a free-text `reason` and any other field
project nothing, and only a code-shaped `error` counts as a refusal — so an argument value such as
`--api-key <value>` is diagnosable locally and never echoed to a `peerStatus` reader.

## 3. The plan and the grant reference

`plan.py` re-validates the `peer-trial-v1` document (closed schema, prompt hash, unique member ids
and seats, deadline in the future, `maxWorkers`), and adds two Python-side rules:

1. **One group is one Run.** All members of a group must name the same `grantRef`; two grants in one
   group would be two approvals behind one Run (`group_needs_one_grant`).
2. **Board ON** requires the widest team to fit in `maxWorkers` (`team_must_fit_concurrently`) — a
   team is admitted as a whole, and serialising it through fewer slots would fabricate a team that
   never overlapped. **Board OFF** requires each member to be its own group
   (`board_off_member_must_be_its_own_group`), because Board OFF means one Run per independent peer.

Member ids are additionally required to be safe path components (no `/`, `\`, NUL, or `.`/`..`),
because the Runner uses each id as a directory name under the state directory.

`runtime` is the **Worker launch pin** (#169). `agent` and `model` are both **required** and become
`--agent` / `--model`: a Worker started without a pinned model runs the host's own agent
configuration, which is default drift rather than the plan the operator approved. A plan that keeps
the old single `runtime.profile` is refused by name (`runtime.profile` / `profile_replaced`), because
that one string was passed as `--agent` and so could never pin a model as well.

The two optional options are capability-bound rather than agent-blind: `backendVariant` (Trae's
Max/standard switch) is refused for any other agent (`backend_variant_agent_not_applicable`, values
`max`/`standard` only), and `effort` is refused for `pi` (`effort_agent_not_applicable`), whose
thinking ladder the CLI deliberately does not rewrite. Which agent/model/effort/variant
*combinations* exist — Trae `gpt-5.4` requiring an explicit `standard`, a model with no Max option, an
agent with no launch-time model selection — is the runtime's per-model catalog, checked at dispatch.
That refusal arrives as `worker_start_failed` and aborts the group; no default is invented here.

`ready` is not by itself proof of the pin. The controller compares the receipt's `requested` and
`effective` selections with the plan for every field the plan pins, and records
`{requested, effective, verdict, detail}` in its journal. A missing, malformed or disagreeing receipt
is `verdict: unproven`: the `worker_started` Dispatch is kept, the group is cut off through the
normal cutoff → stop → release path, and the fact is recorded as `launch_unproven` /
`worker_launch_unproven`. A failed or unknown start records the same launch evidence, so the
operator path still sees what was asked. The scheduler carries the record into the capture row,
`members.v1.json` and `trial-summary.json`; the archived report states the plan's pin and each
member's effective launch (`unproven` when there is no receipt).

`grantRef` points at a pinned `start_grant` submission record — the same document
`start-grant-mint --record-file` accepts. The Runner reads `grantId` and `objectiveText` from it after
re-verifying the pinned sha256, and re-reads the grant through `start-grant-show` before creating
each Run. The referenced document must still hash to the pin (`preserve`-style freshness); a changed
file is `peer_plan_invalid/pin_changed`.

## 4. Journal, lock and reservations

* One append-only `<stateDir>/journal.v1.jsonl` (`peer-trial-journal/v1`), one writer, `fsync` per
  record. `orchestration.peerStatus` reads its **last** line for the trial state.
* One `flock` on `<stateDir>/scheduler.lock`; a second scheduler is refused with
  `peer_scheduler_exists` **before** it spawns anything.
* Reservations are journal records, not a mutable table: `reservation_requested`,
  `reservation_released`, `controller_reclaimed`. `ReservationBook` folds them in file order, so a
  restart recomputes the same outstanding reservations.
* A release requires non-empty evidence and refuses while any member's start is `unknown`; an
  unverifiable controller keeps its controller slot.
* The trial states are `prepared → provisioning → running → stopping → quiescent → captured →
  released → archived`. A failed step records its reason and does not advance.

Workspace evidence lives beside the journal (`<stateDir>/slots/<slotId>/`, `captures/<slotId>/`,
`captures/trial-summary.json`, and `freeze.v1/` — the frozen copy of the capture the archive step
is built from, see §6.7); the scheduler writes a slot assignment **before** it creates the
controller terminal, and a wrapper script whose `exec` line names only paths derived from that state
directory.

### 4.1 Observation projections (D7)
The scheduler publishes two read-only projections inside the state directory; `orchestration.peerStatus`
reads them back and adds only `configured`/`source`/gaps. They are not a second state store — the journal
stays the only authority on the trial state.

| File | Built from | Rules |
| --- | --- | --- |
| `<stateDir>/members.v1.json` | plan, `controller.fold` of `slots/<slotId>/controller.jsonl`, the capture row, and a bounded `git diff --numstat` per worktree | one row per planned member; an unreached member is `null`s, not zeros; a clean tree is a measured `0`; an unreadable diff is `null` + `diff_summary_unavailable`; usage is the capture's pre-release record with `tokens: null` when it carried none |
| `<stateDir>/evaluation.v1.json` | `Evaluator.archive_summary` when the plan declares an evaluator | public fields only (`claimed`, `manifest`, `editReport` are dropped); `best` is the frozen preselection, else the declared rule over eligible rows; hidden scores appear as `hidden.recorded: true` and never as values; a rule that differs from the plan's is a gap and the plan wins |

Both writes are bounded (`call_bounded` for the evaluator read, subprocess timeouts for git) and a failed
write is a recorded gap (`members_projection_failed` / `evaluation_projection_failed`), never a trial
failure. They are refreshed on each scheduling poll and once more before the summary, so a finished trial
carries its final observation even when the UI never opened.

## 5. Scheduling

* **The evaluator trial is registered before any Worker exists (#170).** When the plan declares an
evaluator and a handle was resolved, the scheduler first copies the pinned scaffold to
`<workingDir>/baseline.v1` (`git archive`, so exactly the pinned commit, no `.git` link, bounded by
the evaluator's own file/byte limits) and calls `register_trial` with the full roster, the plan's
`trialDeadlineAt` as the trial cutoff, that baseline and every member's candidate root. Without this
call the store has no trial, so every Worker `submit` and the closing `archive_summary` are refused
`evaluator_trial_unknown` — the live failure in that issue. Registration is replayable, so a restart
re-runs it against the recorded baseline copy (a copy whose content no longer hashes to the journal
record is a named gap, not a second registration). A registration that cannot be made is one gap
(`evaluator_registration_failed` with the refusal's code) and `evaluation` stays absent; the trial
still runs.
* **Each Run is bound when its controller reports it.** One trial may own several Runs (Board OFF is
one Run per peer), so `bind_run(runId, members)` is recorded per wave from the controller's own
observations. Members submit under their own Run; a member bound to another Run gets
`evaluator_member_mismatch`. The same wave-start path puts the evaluator locators into the slot
assignment, and the controller writes each member's binding document into that worktree's Git
directory before dispatching it, so a Worker's `submit` (see [evaluator §2.0](evaluator.md)) never
needs to be told its own id in a prompt. A binding the controller cannot write is recorded as an
`evaluator_binding_unwritten` gap and does not abort the group.
* **The cutoff is recorded where the scheduler actually stops admitting.** A trial-wide stop marker
or the absolute deadline records a trial-scoped cutoff; a slot watchdog records a member-scoped one
(that slot's members only, because the trial keeps admitting the others). The reason is the
scheduler's own (`operator`, `trial_deadline`, `watchdog`), truncated to the store's 200-character
vocabulary — a truncated record is better evidence than a refused one, because the stop already
happened. A cutoff that cannot be recorded is `evaluator_cutoff_failed`, never silence.
* **One bounded drain at quiescence.** Submissions are admitted by the Worker entry in another
process, so the trusted side rebuilds the admission queue from the store (`recover`) and then
`drain`s it, bounded by the plan's `evaluatorDrainMs`. A drain that exceeds that budget is
`evaluator_drain_failed`; a plan that declares `0` gets `evaluator_drain_skipped` and queued
submissions that are archived as `queued`, not as scores. Draining never extends research time, and
an admission marked `running` when the scheduler restarted becomes `unknown` evidence
(`evaluator_evaluation_unknown`), never a retry and never a zero. **Known limitation:** draining
once at the end means a long trial fills each member's queue bound and then refuses more
submissions (`evaluator_member_limit`); continuous draining is not implemented.
* Provisioning ends with a bounded readiness wait. `git worktree add` creates the directory, but the
  runtime indexes worktrees asynchronously, so `terminal create --worktree path:<new>` issued too
  early is refused with `selector_not_found` (measured 40-200 s of index lag, issue #173). Each
  binding's own selector — the exact value the controller terminal will use — is probed through
  `orca worktree show` until it resolves, under **one** shared deadline (`--worktree-ready-timeout`,
  default 300 s). The deadline is enforced around **every** probe, not once per round: a probe is
  handed the remaining budget as its transport timeout, an answer that arrives after the deadline is
  discarded even when it says "ready", and no later member is probed once it has passed. A timeout
  is `peer_worktree_not_ready`, so the trial stops instead of handing the scheduler a binding it
  cannot address; a refusal that is not `selector_not_found` (for example `selector_ambiguous`) is
  re-raised immediately, and a worktree that is dirty is refused before the runtime is asked at all.
  An empty or malformed identity answer is not readiness, and the verified full `id:` selector from
  the answer replaces the `path:` selector the probe was given. `bindings[].readiness` records the
  requested and resolved selectors, probes and elapsed wait.
* The scheduler reserves **the whole team** before any controller exists and never splits it.
* Controller terminals are lazy per wave: Board OFF creates a Run + controller only when that wave
  holds a reservation and its grant re-validated. Unreclaimed controllers are bounded by
  `min(controllerLimit, groups)`.
* The next wave is admitted only after the previous group's capture, release, retirement and
  terminal reclamation are recorded with evidence. A controller that cannot be re-identified keeps
  its slot, so the bound is never exceeded by "forgetting" it.
* `unknown` start = reservation retained, no second population, no silent team-size reduction.
* A grant that expires (or is revoked) while its group is still queued is skipped with
  `group_skipped/grant_unavailable`; it is not renewed and not used.
* A stop marker (`stop.v1.json`, written by `peerStop` only after the signal was delivered) or the
  absolute `trialDeadlineAt` stops new admissions, requests cutoff intents, and keeps the trial's
  original deadlines. Nothing is recomputed from "now".
* Each poll, the controller also consumes its Run's FIFO lifecycle inbox (`orchestration check` +
  `--ack`; M0 §3). A settled `worker_done` names the exact Dispatch and its outcome. When **every**
  planned member has reported one, the Run finishes before the per-member allowance; a partial set
  of reports never ends it early, and the allowance still ends the Run at its own deadline. The
  inbox is read before the poll's clock decision, so a report landing in the same poll as the
  elapsed allowance is a completion, not a cutoff. A worker_done that names no Dispatch of this Run
  is a `worker_done_unattributed` gap, not a completion, and a message the deterministic controller
  cannot answer (a `question`/`escalation`) is consumed and recorded as
  `peer_mailbox_message_unhandled` rather than blocking the FIFO. An unreadable inbox is
  `completion_unobserved` and does not stop the cutoff from being enforced.

## 6. Termination and evidence order

For each group, the controller stops its Workers, either at a member's cutoff or once that member
reports `worker_done`; the scheduler then:

1. **Cutoff/stop** — per-member deadline, the stop intent, or the member's own `worker_done`; the
   controller revokes each member (`board-revoke-member`) before waiting, and closes the Board on a
   whole-Run stop, or before retiring a Run that had no stop close.
2. **Quiesce** — the controller's `worker-stop` must return a settled receipt (`stopped` /
   `succeeded` / `failed` and no `lastError`); anything else is `worker_stop_unknown` and is not
   released.
3. **Usage** — `worker_usage_preserve.py` is called before release. The receipt is always
   `final: false`; an unconfigured or unsupported provider is `coverage: unknown`.
4. **Capture** — final HEAD, binary diff, status and permitted untracked hashes per worktree; the
   Board export (when enabled) bound to the snapshot the first page minted. Each blocking step has a
   bounded wait (`capture_step_timeout`) so a slow export cannot postpone the release request. The
   evaluator's own bundle is captured **once, at the state level**
   (`captures/evaluator-summary.json`), after the drain; a per-wave read (the previous shape) froze
   the first wave's partial view, so a multi-wave trial archived an `evaluation` with none of the
   later submissions in it. The only writer of `captures/**` is this scheduler
   process, holding the journal lock, in one thread: every capture write returns before `_release`
   and `_archive` run, and a capture that fails leaves the journal at `quiescent`/`captured` (never
   `released`), so an interrupted capture cannot be archived as if it were whole.
5. **Release** — the scheduler writes the `release` intent; the controller calls `worker-release`
   and retires the Run only when every member was released. `retained`/`release_pending`/unknown is
   kept as such and blocks retirement. A `worker-start` that answers `state != ready` did create a
   terminal, so the receipt's `dispatchId` is kept and that Dispatch is released with
   `worker-release` — never `worker-stop`, because no agent started and no exit could be proven. A
   start that failed *before* a Dispatch existed (a typed refusal) owns nothing and blocks nothing;
   an `unknown` start keeps blocking, because it may own a terminal nobody can name. Leaving the
   first case unreleased is what made a zero-Worker `start_aborted` group answer
   `strict_coordinator_required` at retirement (a `not_requested` residual) and left the Run
   unretired (issue #172).
   **Known gap (native rule, not fixed here).** The native server makes only a `succeeded`/`failed`
   Worker releasable, so a member that was *stopped* (`worker-stop` settles it `stopped`) is
   answered `retained` / `worker_state_unproven`. A trial whose members were cut off instead of
   reporting `worker_done` therefore keeps its Run unretired; retiring it needs either a released
   surface or an explicit `--accept-residuals` decision, which the controller does not take on its
   own. The D tests keep both answers apart.
6. **Reclaim** — `orca terminal close` must report `ptyKilled`; otherwise the controller slot stays
   occupied and the reservation is not released.
7. **Archive** — freeze, then archive the freeze. The freeze (`open_freeze`, `<stateDir>/freeze.v1/`)
   enumerates the capture, verifies one read per file, enumerates **again** and requires the same set
   with the same kernel identity per file, cross-checks every bundle's own `capture.json`, and only
   then seals one snapshot (`freeze.v1.json` + the bytes, renamed into place). A file that landed
   late, vanished or was rewritten makes that comparison fail and the freeze is retaken (bounded);
   a capture that never settles is `peer_capture_changed` before any archive directory exists. The
   archive step then copies **that snapshot** — never the live capture — to the archive root, writes
   the manifest, re-reads the copies and recomputes every hash. A retry verifies and reuses the
   same snapshot (so the existing directory describes the same bytes), compares the live capture
   with it, and records `capture_changed_after_freeze` when they differ instead of absorbing the
   difference; a snapshot that no longer verifies is `peer_capture_changed`. A different capture of
   the same trial id is `archive_manifest_mismatch`, never a second directory.

   Everything the archive derives comes from that snapshot, including what is not a copied file:
   `report.md` and the index entry's `members` are rendered from the **frozen**
   `capture/trial-summary.json`, never from the live one (review finding, issue #172: a report
   rendered from the live file contradicted the summary archived beside it). A frozen summary that
   is missing or does not parse is `peer_capture_invalid` / `peer_summary_invalid` — the retry
   refuses instead of rendering prose the evidence does not support, and it never re-freezes.

   Durability of the published snapshot is what the code does, no more: each frozen file is created
   with `write_new` (write, `fsync` the file, `fsync` its directory), the snapshot directory is
   fsynced, `os.rename` publishes it, and the parent directory is fsynced after the rename. No global
   `sync` is placed anywhere in that path. That is an fsync-ordered rename on the filesystem holding
   the state directory — the same boundary `delivery_archive` relies on — and **not** a claim about
   power loss, a filesystem that ignores `fsync`, or an NFS server losing acknowledged writes.

`trial-summary.json` is written inside the capture (before archiving) with the archive verdict as
`pending`; the verdict itself is the journal's `archived` record and the archive index entry.

### 6.1 Termination reason

The controller's own slot log distinguishes the two ways a Run can end: `completion` (that member's
`worker_done` ended it) and `cutoff` (a deadline/watchdog/stop ended it), plus one
`run_termination` record. `fold` exposes `completed` per member and `termination`;
`trial-summary.json.termination` carries the trial rollup:

* `completed` — every planned member reported `worker_done` before its allowance;
* `cutoff` — at least one member was ended by a per-member allowance, watchdog or whole-trial
  deadline;
* `mixed` — a multi-Run trial whose slots ended differently;
* any other single value is the stop marker's own reason (for example `operator`);
* `unknown` — nothing could classify the end (for example a group whose start failed).

The per-slot map is kept alongside the rollup, so a Board-OFF trial with independent Runs does not
lose each Run's own answer.

## 7. Usage and missing data

* `usage.final` is always `false` in a Runner summary.
* A member with no receipt has `tokens: null` and `coverage: "unknown"`; a number without a receipt
  is refused by `summary.validate`.
* Summing cumulative session snapshots is not done here; a provider that survives stop but not
  release is covered by the frozen §7.2 window and nothing else.

## 8. Archive adapter

One append-only index, a new `trial` key (M0 §7.1):

* name `trial-<trial-id>-<slug>` (both parts slugged mechanically; reverse lookup is the index,
  never the directory name);
* `issue` is `null` for an issue-less trial — no number is fabricated; an issue-backed trial passes
  the real issue and worktree instead;
* `manifest.json` keeps per-file sha256, and `lookup(root, trial=...)` returns
  `archived`/`unverified`/`none`/`unknown` exactly like the issue form — on the CLI too:
  `delivery_archive.py lookup --root <root> --trial <trial id>` (`--issue` / `--worktree` /
  `--trial`, exactly one);
* `declare_none(root, trial=...)` returns `archived: none (<reason>)`;
* the issue-keyed behaviour is unchanged (existing `delivery_archive` tests still pass).

Read-back is a read plus a recomputation. No global `sync` is placed before it: on an NFS4 workspace
that call can hang in `D` state and the verification would never run.

## 9. Fault model (what is and is not supported)

Frozen by M0 §6.3–§6.4; this implementation does not widen it.

| Fault | This Runner | Not claimed |
| --- | --- | --- |
| scheduler dies, controller alive | the controller enforces its own per-member cutoff/stop from the plan and the stop marker, and still consumes `worker_done` from the Run's inbox, so a fully reported group becomes `awaiting_release` without a scheduler; the next scheduler reconciles from the journal | archive/release: without the scheduler's capture, the controller records `awaiting_release` and exits after a bounded wait |
| scheduler + controller die | nothing can prove the owner role; the Run is fenced | no automatic stop/release/retire; the audited `operator-stop`/`operator-release` (N3) path is the only recovery |
| Orca runtime restarts, daemon alive | PTYs survive; the controller journal is reconciled on the next run; the controller identity is recoverable per N1 | "restart means resumed" is not claimed: unverifiable resources are reported |
| terminal daemon dies | scope cleanup is process-group SIGTERM/SIGKILL | not a trial-semantic stop, no usage/capture |
| host power loss / kernel panic | nothing | restart-time reconciliation only |
| network/SSH loss | `unverifiable` | never reported as `exited`; no slot released |
| grant expiry/revocation | blocks new admission | not a kill switch for a running Worker |

**Deadline timer (`guardian.py`).** `systemd-run --user --on-active=…` may append the same `cutoff`
intent the scheduler writes, and a live controller executes it. It never stops, releases, revokes,
closes or retires anything, and it is refused by name (`peer_guardian_unsupported`) when PID 1,
the user manager or `systemd-run` is unavailable. Unattended deadline enforcement after controller
death remains **unsupported** until N3's operator path is exercised in the isolated A1 fault test.

## 10. Refusal codes this layer owns

`peer_plan_invalid`, `peer_plan_hash_mismatch`, `peer_schema_unsupported` (shared names with the
bridge), `peer_state_dir_invalid`, `peer_scheduler_exists`, `peer_journal_invalid`,
`peer_state_transition_invalid`, `peer_reservation_duplicate`,
`peer_reservation_unknown`, `peer_release_unproven`, `peer_reclaim_invalid`,
`peer_controller_exists`, `peer_controller_start_unknown`, `peer_controller_reclaim_unknown`,
`peer_controller_reclaim_unproven`, `peer_controller_wrapper_changed`, `peer_assignment_invalid`,
`peer_assignment_conflict`, `peer_grant_unavailable`, `peer_grant_mismatch`,
`peer_grant_already_bound`, `peer_provision_failed`, `peer_provision_missing`,
`peer_worktree_conflict`, `peer_worktree_dirty`, `peer_worktree_not_ready`,
`peer_provision_unavailable`,
`peer_native_outcome_unknown`,
`peer_control_plane_invalid`, `peer_capture_missing`, `peer_capture_invalid`,
`peer_capture_changed`, `peer_summary_invalid`, `peer_guardian_unsupported`,
`peer_guardian_intent_invalid`,
`peer_archive_unconfigured`, `archive_failed`, `archive_manifest_mismatch`,
`archive_key_invalid`, `archive_trial_invalid`, `archive_members_invalid`.

`NativeRefusal` keeps the native code (for example `strict_coordinator_required`,
`start_grant_worker_limit`, `board_observer_required`), so a caller can distinguish a contract
refusal from this layer's own.

Gaps this layer records rather than refusing (they describe a trial that still ran):
`evaluator_unconfigured` (a declared evaluator with no handle), `evaluator_registration_failed`
(with the store's own code and, for a baseline copy, `stage: baseline`; a copy whose content no
longer hashes to its record is `baseline_copy_changed`), `evaluator_run_unbound`,
`evaluator_queue_overflow` (an admission recovered over a queue bound), `evaluator_cutoff_failed`,
`evaluator_recover_failed`, `evaluator_drain_failed`, `evaluator_drain_skipped`,
`evaluator_evaluation_unknown`, `evaluator_capture_failed`,
`evaluator_worker_entry_unavailable` and `evaluator_binding_unwritten`
(folded from the controller's own slot log).

## 11. Verification status

| Layer | Status |
| --- | --- |
| D (deterministic, offline) | Implemented: `swarm/tests/core/test_peer_runner_plan.py`, `..._journal.py`, `..._native.py`, `..._provision.py`, `..._scheduler.py`, `..._controller.py`, `..._archive.py`, `..._docs.py`, `..._overview.py` (D7 observation projections and the adapter registry), and `..._evaluator_wiring.py` (scheduler ↔ evaluator end-to-end). See the delivery report for the exact command, mode and job count. |
| I (isolated native integration) | **NOT_RUN** in this delivery: no controller terminal, Run, dispatch, stop, release or retire was executed against a native runtime. The fake-native success in the D tests does not substitute. |
| L (real Agent / real benchmark) | **NOT_RUN**: no model, Agent, benchmark or calibration was executed; separately authorized. |

What the D tests do assert: a 16-peer `max_workers=4` fixture creates at most four controllers and
never 16; controller capacity can bound a wider worker limit; provisioning probes each new
worktree's terminal selector under one bounded wait, hands each probe the remaining budget, refuses
a success that lands after the deadline (and never probes later members past it), and refuses
`peer_worktree_not_ready` when the runtime never indexes it; a non-`selector_not_found` refusal is
not retried, an empty/malformed identity is not readiness, a dirty worktree is refused before the
probe, an adopted worktree is checked too, and invalid/non-finite timing inputs are refused; a
provisioning step longer than the capture timeout but inside its own budget still reaches
scheduling, while one that times out starts no controller; an unknown controller start keeps
its reservation; a queued expired grant is skipped; restart does not repeat a controller start or change
the deadline; a fully reported group ends before its allowance as `completed`, a partial report keeps
waiting until the remaining member's cutoff (reason `cutoff`), a report landing in the same poll as
the elapsed allowance is a completion, an unattributed `worker_done` is a gap, and an unreadable
inbox is recorded once while the cutoff still runs; stop without exit evidence is not released; a
failed start that still owns a terminal is released and the Run retires, while a release the server
answers `retained` — including the `worker_state_unproven` answer a *stopped* Worker gets — keeps
blocking it (issue #172); an archive failure is not reported as archived; the archive is built from
one persisted snapshot, so a file that lands after the enumeration is in the archive, a file
rewritten during the read is archived at its settled bytes, a capture that keeps changing is
`peer_capture_changed` with no archive directory or snapshot left behind, a retry reuses the frozen
snapshot (and a later live change is reported, not absorbed), and a snapshot that no longer verifies
is refused; a retry reuses the same capture; unknown usage is
`null`, not `0`; the archive's report and member list are rendered from the frozen summary (an
edited live summary after the freeze shows up only as `capture_changed_after_freeze`), a frozen
summary that does not parse is refused rather than replaced, a crash before the publish rename leaves
no snapshot behind, and the published one is created through `write_new` with its directory fsynced;
the member projection publishes one honest row per member and a clean diff is `0`
while an unreadable one is `null` with a gap; an evaluator projection is absent (not empty) when no
handle is configured, and a Worker's self-reported claim never reaches it.

For the evaluator wiring specifically (`test_peer_evaluator_wiring.py`, D level, real store and
fixture harness): a trial that declares an evaluator registers it before any controller starts,
records the pinned baseline copy in the journal, binds the Run its controller reports and archives a
submission the Worker admitted through its own binding — scored by the harness from the submitted
bytes, eligible, and with no raw harness text or process evidence in the Worker-facing projection; a
trial that ends on a stop marker records the trial cutoff (reason from the marker) with no Run bound;
a slot watchdog records a member-scoped cutoff and leaves the trial scope unset; a Board-OFF trial
binds two Runs and archives both members' submissions; a scaffold that cannot be copied is one
`evaluator_registration_failed` gap with the store never registered and `evaluation` absent; and a
declared evaluator with no handle stays the older `evaluator_unconfigured` gap with no registration
event.

## 12. Public boundary

No host paths, credentials, private policy values, real Run/Task/Dispatch/terminal ids, private
adapter configurations, calibration data or archived evidence live in this package or its tests.
Deployment supplies the archive root, usage binding, controller python and native CLI resolution at
runtime; the private execution plan pins them by hash where the design requires it.
