# Generic evaluator protocol (D5)

> **Status:** implemented and tested at the D level (deterministic, offline) only. This document
> describes a public contract, not a deployed service: no evaluator service runs, no real
> benchmark or dataset was executed, no calibration data was produced, and nothing here is a live
> acceptance result. I-level (isolated native) and L-level (real Agent/benchmark) evidence is
> `NOT_RUN`. Operational use requires the authorization described in
> [peer-swarm-board.md](../design/peer-swarm-board.md) §6 and a private execution plan.

Scope: the Runner core knows nothing benchmark-specific. An adapter supplies the edit surface,
harness command and scoring formula ([MLS-Bench adapter](mls-bench-adapter.md)). This separation
is the contract, not a convenience: the core enforces identity, immutable bytes, queue bounds,
isolation declarations, cutoff and selection identically for every adapter.

## 1. Protocol version and identifiers

| Item | Value |
| --- | --- |
| Protocol version | `1` (submit/status/result/cutoff/selection documents carry `schemaVersion`) |
| Unknown version | refused `evaluator_schema_unsupported` |
| Identifiers | `trialId`, `runId`, `memberId`, `requestId`: 1–128 chars, `[A-Za-z0-9][A-Za-z0-9._:-]*` |
| Worker entry | `swarm/peer_evaluator.py` (`submit` / `status` / `result`), bound per worktree (§2.0) |
| Submission id | server-minted `sub-<24 hex>`; never derived from a Worker value |
| Timestamps | server clock, UTC ISO-8601; the caller owns no timestamp used for eligibility |
| Config hash | `sha256` of the canonical, schema-validated config document |

A trial registration fixes the roster, the cutoff, the pinned baseline hash, each member's
candidate root, the adapter identity (`name` + `version`), and the config hash. Registering the same
values again is a replay; any difference is `evaluator_trial_conflict` (the trial is not silently
rebound).

**Runs are bound separately.** One trial is one plan but not necessarily one Run: with Board OFF
every member is its own group, so the Run owners create their Runs after the trial starts. The
trial-level registration (`trial.json`) is therefore written once, before any Worker exists, and
`bindings.json` records `runId -> [memberId]` as each controller reports the Run it created:

* a Run is bound once — rebinding it to different members is `evaluator_trial_conflict`
  (`run_rebound`);
* a member of a trial belongs to exactly one Run — binding it to a second Run is
  `evaluator_trial_conflict` (`member_already_bound`);
* `trial_public` reports the map as `runs`, plus `runId` as the single-Run spelling (`null` for a
trial registered before its Runs exist).

Membership is checked against that map: a submission naming a Run this member is not bound to is
`evaluator_member_mismatch`, exactly like a wrong Run id. A store written before `bindings.json`
existed reads as the single Run named at registration, so no migration is needed.

Offline (D-level) this contract is exercised by `swarm/tests/core/test_peer_evaluator.py`
(`test_a_trial_registered_before_its_runs_binds_each_run_once`) and, through the scheduler, by
`test_peer_evaluator_wiring.py`. No deployment registers a trial by itself.

## 2. Operations

All mutations return a document with `ok`, and refusals raise/return a typed error code. A Worker
only ever calls the member-scoped operations (`submit`, `status`, `result`); `cutoff`,
`select`, `freeze_selection`, `record_hidden`, `drain`, `recover`, `bind_run` and `archive_summary`
belong to the trusted controller running on the execution host.

### 2.0 The Worker entry (`swarm/peer_evaluator.py`)

A Worker submits from inside its own worktree:

```bash
python3 <swarm>/peer_evaluator.py submit --request-id r1 --file src/kernel.py
python3 <swarm>/peer_evaluator.py status
python3 <swarm>/peer_evaluator.py result --submission sub-<24 hex>
```

* **The identity is bound, not chosen.** The Run owner writes one binding document
  (`schemaVersion`, `trialId`, `runId`, `memberId`, `evaluatorRoot`, `evaluatorConfig`, `entry`) into
  that member's own worktree Git directory (`git rev-parse --absolute-git-dir`), before the Worker
  starts. The entry reads it there (or from `--binding`/`--worktree`); explicit
  `--trial/--run/--member` may only *agree* with it — a disagreement is
  `evaluator_identity_conflict`, never a preference. What the entry does **not** decide is *whether*
  to submit: that is the deployment's task prompt (a plan field, pinned by
  `task.promptSha256`), which must name this entry; the binding then supplies where and as whom.
* **Only the member verbs exist.** `cutoff`, `drain`, `select`, `freeze_selection`, `record_hidden`
  and `archive_summary` are not subcommands of this entry; a Worker cannot extend its own time or
  read controller material through it.
* **The answer is projected.** The entry returns an allowlist of public fields, so harness output,
  process evidence, another member's row and hidden scores cannot leak by being added to the store.
  A harness-reported `invalid` reason is the fixed `harness_reported_invalid` label. `--file` paths
  are relative to the member's **worktree root** (the registered candidate root), which is not
  necessarily the shell's cwd.
* **Exit status:** `0` accepted, `1` refusal (the JSON line carries the code), `2` refused argument
  vector.
* **Not an isolation boundary.** The entry runs with the Worker's own UID; Tier 1 is cooperative, so
  a same-UID candidate can still read sibling worktrees, the store and the binding file directly.
  What is enforced is the protocol's answer, not filesystem separation.

What the gate does *not* claim: the binding file is not a credential. A same-UID Worker can read
another member's binding, and a Worker that guesses a teammate's `(run, member)` inside a shared
Board-ON Run can submit as that member; that is the declared Tier 1 non-claim, and it is why
cross-member isolation is a Tier 2 requirement rather than a property of this entry.

### 2.1 `submit(request)`

```jsonc
{
  "schemaVersion": 1,
  "trialId": "...", "runId": "...", "memberId": "...", "requestId": "...",
  "files": ["src/kernel.py", "src/extra_helpers.py"],
  "candidateSha256": "<optional manifest hash>",
  "claimed": {"score": 0.001, "outcome": "valid"}   // optional, untrusted, never scored
}
```

Rules, in order:

1. Schema version, identifier shape, the full member tuple `(trial, run, member)` and the client's
   config hash are checked. A client built from a different config (for example an edited adapter
   edit surface) is `evaluator_config_mismatch`, because admission is where the surface is judged. A
   worker from another group receives `evaluator_member_mismatch`; no other member's ids are
   returned.
2. The member's effective cutoff must not have passed (`evaluator_cutoff_reached`).
3. A repeated `(member, requestId)` is a replay: the same bytes return the same submission; changed
   bytes return `evaluator_submission_conflict`. The recorded digest is authoritative when the
   request declares `candidateSha256`; otherwise the current candidate root is re-read.
4. Every submitted path is a plain relative path. Each component is opened with `O_NOFOLLOW` +
   `O_NONBLOCK`, the final descriptor must be a regular file, and `fstat` before/after the bounded
   read must match. Symlinks, directories, FIFOs, traversal, non-UTF-8 keys, oversized files and a
   file that changed during the read are refused.
5. The manifest (`path`, `sha256`, `size`) is computed from the bytes that were read, and the
   declared `candidateSha256` must match it when supplied.
6. The submission is rebuilt against the pinned baseline and validated against the adapter's
   **baseline** edit surface. A candidate's own line numbers are never consulted.
7. Only then are the bytes copied into the store, read back and re-hashed, and the admission
   queued. The queue bounds are checked before the copy; a failed copy removes the partial
   directory and discards any queued token, so no admission outlives its stored bytes.

Response: `submissionId`, `state: queued`, `acceptedAt`, `candidateSha256`, the manifest, the
accepted edit report, and `claimed: {trusted: false, scored: false}`. A replay adds
`replayed: true` and `contentVerified`.

### 2.2 `status(trial, run, member)` and `result(trial, run, member, submission)`

`status` returns only that member's submissions (id, request, state, score/outcome when finished,
`eligible`) plus the member's queue counts and the declared queue bounds. `result` returns the
public projection: `outcome`, `score`, `metric`, `reason`, timestamps, `candidateSha256`,
`eligible`. Harness output and process evidence stay in the controller-facing record; a Worker
response must not become a channel for hidden-test names. Another member's submission id returns
`evaluator_member_mismatch`; an unknown id returns `evaluator_submission_unknown`.

### 2.3 `cutoff(trial, reason[, member])`

An early cutoff is append-only evidence and idempotent (first reason wins). A member cutoff fences
that member's new submissions; a trial cutoff fences all members. The effective cutoff is the
earliest of the registered cutoff and any recorded cutoff. Cutoff stops acceptance and eligibility;
it does not retroactively change an already accepted submission, and it does not kill a running
harness — drain is separately bounded by the plan's evaluator-drain timeout.

### 2.4 `select`, `freeze_selection`, `record_hidden`

`select` considers **only** results that are valid, accepted at or before the member's cutoff
**and** finished at or before that cutoff. Late/drained results remain in the archive and in
`archive_summary` with `late: true`, and are listed in `ineligible` with a reason
(`finished_after_cutoff`, `submitted_after_cutoff`, or the outcome name). Ordering is the declared
rule: score in the adapter's direction, then earliest acceptance, then `candidateSha256`. There is
no implicit fallback to an invalid or late result.

`freeze_selection` persists that decision before any hidden scoring and returns a selection hash.
Re-freezing after a new eligible result would change the candidate; that is refused
(`evaluator_selection_frozen`) rather than silently re-deciding.

`record_hidden` requires the frozen selection. It records hidden scores for audit and returns the
frozen primary candidate plus a hidden ranking; `selectionChanged` is always `false`. Hidden
scores are never an input to `select`, and no code path chooses a different candidate from them.
The evaluator never writes a shared leaderboard and never reads an upstream benchmark checkout.

### 2.5 `drain`, `recover`, `archive_summary`

`drain` evaluates queued submissions until the queue is empty or `max_items` is reached. Each
evaluation rebuilds the candidate from the pinned baseline plus the stored submission bytes,
re-hashes the rebuilt tree, **re-checks the edit surface**, and only then runs the adapter harness.
The result record contains the outcome, score, adapter/config identity, isolation declaration,
captured process evidence and timestamps. The re-check is what keeps a stored admission from being
scored against a wider surface than the one the scoring process declares, and its refusal is a
recorded `outcome: error` rather than a score.

`recover` re-enqueues admissions still marked `queued`. An admission marked `running` has no
verifiable child after a restart, so it becomes `outcome: unknown`, `score: null`, reason
`evaluator_restarted`; it is never retried and never recorded as zero.

`archive_summary` is the controller-facing bundle for `trial-summary.json`: every submission with
its manifest, edit report, untrusted claims, outcome, score, eligibility and lateness, plus the
frozen selection, hidden record, cutoff records, queue snapshot and isolation declaration.

## 3. Baseline edit surface

The adapter declares allowed line ranges as `{path: [[start, end], ...]}` over **baseline** line
numbers, plus `allowedNewFiles` globs and optional `deletableFiles`. The core diffs the rebuilt
candidate against the baseline and checks each non-equal opcode:

- replacement/deletion of baseline lines `[a, b]` is allowed iff some range satisfies
  `start <= a` and `b <= end`;
- an insertion at baseline boundary `p` (content inserted immediately before baseline line `p`) is
  allowed iff `start <= p <= end + 1`, because the diff opcode has an empty baseline extent.

The edge cases are the point: inserting immediately before the first or immediately after the last
line of the region is inside it, while inserting one line outside is refused. An edit whose
candidate line numbers happen to fall inside a region after the worker inserted lines above it is
still refused, because only baseline coordinates are judged. Files without a declared range,
removal of a file not listed as deletable, and new files outside the declared globs are refused.

## 4. Queue and resources

- Per member, `queued + running` is bounded (`maxOutstandingPerMember`); the queue depth is bounded
  globally (`maxQueueDepth`). Both refusals are typed (`evaluator_member_limit`,
  `evaluator_queue_full`) and happen before the submission is stored. The bound is counted from the
  **stored** submission states, not a process-local queue: the Worker entry is a fresh process per
  submission, so an in-memory count would always read zero and never refuse.
- Scheduling is deterministic round-robin over members: each dequeue starts at the member after the
  one just served, so a member with a backlog cannot starve another member's single request.
- Accepted / queued / started / finished timestamps are recorded server-side. Queue wait is part of
  the worker's wall clock and must be reported separately from harness runtime.
- Limits are declared explicitly: wall seconds, CPU seconds, address space, captured output bytes
  and thread count. The runner applies CPU/address-space/descriptor/core limits with `setrlimit`,
  enforces wall time with a timer, and kills the child's process group (`SIGKILL`) on timeout;
  output capture is bounded in memory while still draining the pipe.
- `cpuAffinity` calls `sched_setaffinity`. It is **affinity, not exclusive physical-core
  allocation**: SMT siblings, cpusets, other tenants and contention remain outside this claim.

## 5. Execution isolation and its limits

The trusted service never imports submitted code. It reconstructs the candidate tree in a sandbox
and runs the adapter's argv as a child process with `start_new_session=True`, `close_fds=True`, no
pass-through descriptors (`pass_fds=()`), stdin connected to `/dev/null`, and an environment built
from an allowlist (`PATH`, locale, timezone) plus thread variables and literal values declared in
the reviewed adapter config. Inherited `ORCA_*`, `SWARM_*`, provider keys, cloud credentials and
the service's own variables are not forwarded; credential-shaped names are refused even when an
adapter config declares them.

Tier 1 (`tier1-cooperative`) is what this package can honestly claim: **cooperative same-UID**
isolation. A same-UID candidate can still read sibling worktrees, the evaluator store and hidden
material through other paths, can inspect the service's environment through `/proc`, and has
network access. Files on disk are not quota-bounded; only captured output is. These are declared
non-claims, not gaps to paper over.

Tier 2 (`tier2-enforced`) requires a real executor with tested filesystem, credential, process and
network policy, kept separate from the hidden-data store. This config value is refused
(`evaluator_isolation_tier_unsupported`) rather than accepted and ignored: a configuration flag is
not evidence that an executor exists. Installing UIDs/sandboxes is a separate authorized
deployment.

Hidden material: offline hidden evaluation necessarily supplies hidden inputs to the harness, so
the harness itself can read them. Its logs and results must therefore not be returned to active
Workers — the Worker projection omits process output, and hidden scores are recorded only after the
selection is frozen.

## 6. Outcome vocabulary and scoring

| Outcome | Meaning |
| --- | --- |
| `valid` | harness reported success, exited zero, and produced a finite score for the declared metric |
| `invalid` | harness reported the candidate invalid (its own verification verdict) |
| `timeout` | wall limit reached; the process group was killed |
| `error` | missing/unparsable metrics, non-zero exit without a valid verdict, non-finite score, adapter/config refusal, or a refused candidate/rebuild |
| `unknown` | no verifiable result (for example, the process was marked running when the service restarted) |

`score` direction is adapter-owned (`minimize` or `maximize`) and the config must state the same
direction; a mismatch is refused. Scores must be finite numbers; booleans, strings, `NaN` and
`inf` are errors. A Worker's own `claimed` labels and scores are stored under `trusted: false` and
never influence classification or selection.

## 7. Calibration procedure (operator-only)

Calibration is not part of a Worker's evaluation and is not implemented as a public command. When
it is authorized, the procedure is fixed before any Agent starts:

1. Pin benchmark, package, scaffold, harness, dependency and scorer versions, plus task metadata,
   allowed edits, dataset/seed hashes, metric direction and aggregation.
2. Discover commands from the installed version; an older deployment recipe is not a command
   contract.
3. Run every selected built-in baseline in the exact evaluation slots and thread settings used for
   candidates, with the declared warmup/repetition policy.
4. Measure score variance and queue/service time under one-slot and the planned multi-slot load.
   Predeclare acceptable noise and validation thresholds; fix or recalibrate before collecting
   comparison samples.
5. Do not treat a host's logical CPU count as available physical cores, and do not reuse
   leaderboard scores from other hardware as a local baseline.
6. Calibration with hidden data stays operator-only; it does not enter Worker prompts, submissions
   or results.

This task ran no calibration: no package was installed, no benchmark slot was executed and no
noise threshold was measured. That evidence is `NOT_RUN`, not "configured".

## 8. Error codes

| Code | Meaning |
| --- | --- |
| `evaluator_schema_unsupported` | unknown protocol `schemaVersion` |
| `evaluator_request_invalid` | missing/unknown field, bad identifier or oversized claim |
| `evaluator_config_invalid` / `evaluator_config_missing_field` / `evaluator_config_unknown_field` | bad, absent or unknown evaluator config field (including an unavailable `cpuAffinity`) |
| `evaluator_trial_unknown` / `evaluator_trial_invalid` / `evaluator_trial_conflict` | no such trial / bad registration or Run binding / different re-registration, `run_rebound`, `member_already_bound` |
| `evaluator_config_mismatch` | the client's config hash is not the trial's registered pin |
| `evaluator_binding_missing` / `evaluator_binding_invalid` / `evaluator_binding_unavailable` / `evaluator_binding_conflict` | no Worker binding for this worktree / malformed binding / unreadable worktree or binding / a second binding disagrees with the first |
| `evaluator_identity_conflict` | explicit `--trial/--run/--member` contradict the binding |
| `evaluator_member_mismatch` | wrong run, unknown member, or another member's submission id |
| `evaluator_submission_unknown` / `evaluator_submission_conflict` | unknown id / same request with different bytes |
| `evaluator_candidate_hash_mismatch` | declared digest differs from the bytes read |
| `evaluator_candidate_path_unsafe` / `evaluator_candidate_missing` / `evaluator_candidate_raced` | traversal, symlink, non-regular, absent, or changed during the read |
| `evaluator_candidate_too_large` / `evaluator_candidate_invalid` | file/count/size bound, empty or duplicate file list |
| `evaluator_edit_outside_surface` / `evaluator_edit_unsupported_file` / `evaluator_edit_surface_invalid` | edit in protected coordinates, non-text candidate, bad adapter surface |
| `evaluator_member_limit` / `evaluator_queue_full` / `evaluator_queue_duplicate` | per-member outstanding bound / global queue bound / the same admission token pushed twice |
| `evaluator_cutoff_reached` | submission after the effective cutoff |
| `evaluator_result_pending` | result requested before the evaluation finished |
| `evaluator_selection_required` / `evaluator_selection_frozen` / `evaluator_hidden_invalid` / `evaluator_hidden_conflict` | hidden scoring without a frozen selection / re-freeze would change the candidate / invalid hidden score / conflicting hidden record |
| `evaluator_isolation_tier_unsupported` | Tier 2 (or unknown tier) requested |
| `evaluator_root_invalid` / `evaluator_root_insecure` | store root missing, linked or not owner-only |
| `evaluator_baseline_invalid` / `evaluator_baseline_unsafe` | unpinnable baseline: not a directory, empty, too large, or containing a symlink/special file |
| `evaluator_store_corrupt` / `evaluator_candidate_bytes_changed` | stored bytes no longer match the manifest |
| `evaluator_adapter_mismatch` / `evaluator_score_direction_mismatch` / `evaluator_adapter_config_invalid` | adapter/config identity or shape errors |
| `evaluator_adapter_unsupported` | a plan declares an adapter name/version this build does not provide (the Runner resolves it from the registry rather than substituting another adapter) |

## 9. Storage and durability

One owner-only root (mode `0700`) holds the trial record, the pinned baseline, per-request
idempotency records, immutable admission and result records, the run sandboxes, the selection,
hidden and cutoff records, and an append-only event log. Writes use exclusive creation plus
`fsync` of the file and its parent directory; result and admission records are never overwritten,
while the mutable state markers (`queued`/`running`/`finished`) use an atomic replacement. A
restart is handled by `recover`, not by re-running an unknown evaluation.

## 10. Public boundary

This package and its tests contain no host paths, credentials, private policy, real calibration or
submission data, and no live Run/Task/Dispatch/terminal identifiers. Deployment supplies the
baseline directory, member worktrees, harness argv and archive root at runtime; a private plan pins
the config hash. Do not commit a private adapter config, a real harness path, a hidden dataset or a
leaderboard copy.

## 11. Verification status

| Layer | Status |
| --- | --- |
| D (deterministic, offline) | Implemented: `swarm/tests/core/test_peer_evaluator.py`, `..._candidate.py`, `..._adapter.py`, `..._docs.py`, `..._entry.py` (the Worker entry as a subprocess) and `..._wiring.py` (the scheduler registering, binding, draining and archiving through this store); plus the blast-radius mapping test. See the delivery report for the exact command and module selection. |
| I (isolated native integration) | `NOT_RUN`: no evaluator service was deployed and no native runtime was exercised. |
| L (real Agent / real benchmark) | `NOT_RUN`: no model, benchmark, dataset or calibration was executed; separately authorized. |

Passing the offline modules proves only the asserted logic above. It is not a deployment, an
isolation-controlled comparison, or a benchmark result.
