# Pre-registration: N-member Board team vs best-of-N independent Workers (issue #144, alias E1)

> **Status:** pre-registration **template**, not a record of a run. No trial was launched, no Run,
> Worker, controller terminal, model call, benchmark slot or evaluator service was executed for
> this document, and no calibration data exists. D/I/L evidence for the pilot is therefore
> `NOT_RUN` at every level: the Runner it depends on is D-level only
> ([runner.md](runner.md) §11), and this document adds no evidence of its own.
>
> Design baseline: [peer-swarm-board.md @ `927cdfa3`](../design/peer-swarm-board.md) §5.3, as the
> issue fixes it. **This document authorizes nothing** — not a launch, not a deployment, not a
> restart, not a merge, not an issue close. Filling it in and freezing it is the first deliverable
> of the issue; collecting comparison samples needs the separate authorization listed in §12.

How to use it: copy this file to the private execution archive, replace every `<...>` placeholder
with a concrete value from approved private policy, delete no section, then freeze (§11). An
unfilled placeholder is a refusal, not a default. The copy in this repository stays generic: no
host paths, credentials, model keys, real identifiers, hidden data or evaluator configurations.

The two plan documents a batch needs are sketched in
[plan-skeleton.md](plan-skeleton.md) (Board ON team, Board OFF independent), with the offline
validation command and the list of what such a validation does **not** prove.

## 1. Question and claim boundary

**H1.** At equal resourced slots, does an N-member Board-enabled team's primary candidate differ
from the best candidate of a best-of-N independent block?

Direction is **not** asserted, and neither outcome is preferred: a negative result, a null result
and "the pilot cannot tell" are all acceptable conclusions. The pilot is not a gate on any software
delivery, and no software acceptance depends on it.

Claim tiers. Which tier the evidence supports is decided by the isolation actually enforced (§10),
never by the wording of the report:

| Tier actually enforced | Permitted conclusion |
| --- | --- |
| Tier 1 (cooperative, same UID) | Exploratory, explicitly labelled `tier1-cooperative`: plumbing works, and what was observed in a cooperative setting. **Not** an isolation-controlled collaboration result. |
| Tier 2 (separate security context + separate trusted evaluator service, tested) | Isolation-controlled comparison in the setting that was tested. Still one task, one model family, one scaffold. |

Explicit non-claims, to be repeated in the report:

* not a general effectiveness proof for Board collaboration, and not a claim about other models,
  tasks, scaffolds, host hardware or team sizes;
* a correlation between Board read events and candidate changes is **exploratory**; a read event is
  not evidence of causal propagation;
* a single task's advantage is not a recommendation to prefer one arm in production;
* historical leaderboard scores from other hardware are not this pilot's baseline.

## 2. Gates and order of operations

Nothing below may be reordered to obtain a sample, and no arm-2 sample may be collected before
arm-1 prerequisites hold for both arms:

| Gate | Required before proceeding | Stop instead of proceeding when |
| --- | --- | --- |
| **T-0 freeze** | this document, `plan.v1.json`, evaluator config and calibration report hashed and archived (§11) | any §12 input is still a placeholder or was changed after the freeze without a deviation record |
| **T-1 calibration** | the built-in baselines re-measured in the exact evaluation slots on this host, with the pinned warmup/repetition/thread policy; measured variance under one-slot and planned multi-slot load; predeclared noise threshold met (§9) | variance or queue noise exceeds the threshold: fix and recalibrate, and collect **no** comparison samples |
| **T-2 environment** | every advertised §10 restriction verified by test, not by prompt text; isolation tier named and its unclosed channels listed | a restriction the tier claims is unverified: downgrade the claim to Tier 1 and say so in the report, never in a footnote |
| **T-3 samples** | one batch = the arm blocks of §3, executed in the recorded wave order | a launch-skew or abort rule fires: record the group as failed and keep the count (§8) |
| **T-4 selection freeze** | each member's and each block's primary candidate frozen by the public rule (§7) | a selection would need a hidden score: it is not that experiment |
| **T-5 hidden scoring** | selected candidates only, values recorded as present/absent | a hidden score is used to choose a different candidate: report it as out-of-protocol |
| **T-6 report** | §13 fields, unfavourable numbers included | an unfavourable block was dropped: the report is invalid, not "cleaned" |

## 3. Arms, blocks and statistical units

| Arm | `board.enabled` | Plan shape the Runner enforces |
| --- | --- | --- |
| **Treatment (team)** | `true` | one `group` per team = **one Run, one `grantRef`**; N members share it; `limits.maxWorkers >= N`, because a team admitted through fewer slots would be a team that never overlapped (`team_must_fit_concurrently`) |
| **Control (best-of-N)** | `false` | **each member is its own group**, therefore its own Run and its own grant (`board_off_member_must_be_its_own_group`); the best-of-N *block* is a statistical grouping only, never a shared Run |

Filled by the operator:

| Item | Value |
| --- | --- |
| Team size `N` (members per team group) | `<N, integer >= 2>` |
| Teams per batch `T` | `<T>` |
| Independent members per batch `I` (= `T` best-of-N blocks of size `N`) | `<I = T * N>` |
| Batches `k` (planned, fixed before T-3) | `<k>` |
| Statistical units per arm | `<T * k>` team units vs `<T * k>` block units |
| Controller capacity bound (`controllerLimit`) | `<deployment value; capacity = min(controllerLimit, groups)>` |
| Randomization seed for wave order | `<seed>` |
| Wave order record | `<where the realized order is written at T-3, append-only>` |

**The unit is the block, not the member.** With `T=2`, `N=4`, `k=3` (the design's illustrative shape)
that is 6 team units and 6 best-of-4 control units — *not* 24 independent team-member observations.
Individual members contribute dispersion within a block; they are never counted as replicates of the
arm. `k` and `T` are fixed here and are not increased after seeing scores.

Whole-wave rules: complete team waves and matched independent blocks are randomized/interleaved per
the seed, never individual team members spread across non-overlapping hours. All starts must satisfy
the pinned launch-skew tolerance (§5); a team's members must overlap in time — a "team" whose
members ran sequentially is a failed group, not a team sample.

## 4. Fixed factors

Every row must be identical between arms. A difference that cannot be removed is recorded as a
deviation (§13) instead of being described as a controlled variable.

| Factor | Value | Enforced by |
| --- | --- | --- |
| Raw task prompt (`task.prompt` + `promptSha256`) | `<prompt ref + hash>` | plan validation refuses a prompt/hash mismatch |
| Team prompt delta | [the fixed short Board usage block](worker-board-block.md) verbatim, and nothing else | recorded; all other prompt differences listed |
| Baseline repo, `baseSha`, `scaffoldSha` | `<pins>` | plan validation (`git_sha_required`) |
| Worker launch pin (`runtime.agent` and `runtime.model`, both required; optional `runtime.effort`, Trae-only `runtime.backendVariant`, `runtime.cli`) | `<approved pin>` | plan refuses a missing agent or model, a profile, a Trae variant on another agent, Pi effort, or an invalid value; `runtime.cli` is an executable name on `PATH`; the per-model option ladder is refused by the runtime at dispatch |
| Per-member duration (`limits.perWorkerDurationMs`) | `<ms>` | plan + controller cutoff |
| Trial deadline (`limits.trialDeadlineAt`, absolute, UTC) | `<instant>` | plan + scheduler; never recomputed from "now" |
| Launch skew tolerance / startup timeout | `<launchSkewMs> / <startupTimeoutMs>` | plan; violation aborts the group |
| Submission allowance (`budget.maxSubmissions`, per member) | `<int>` | plan range-check only; evaluator queue depth (`maxOutstandingPerMember`/`maxQueueDepth`) is a separate limit |
| Aggregate budget (`budget.maxCostUnits`) and its stop owner | `<units> / <which component stops>` | best-effort stop only; no hard billing claim |
| Evaluation slots: threads, CPU/memory limits, affinity | `<values>` | evaluator config `limits`/`cpuAffinity`; affinity is not exclusive cores |
| Warmup / repeats / task slot | `<policy>` | calibration (§9) and evaluation slots |
| Evaluator adapter, version, `configSha256` | `<adapter@version + hash>` | plan refuses a config whose hash drifted |
| Score direction and tie break | `<minimize|maximize>` + `earliestAccepted`, `candidateSha256` (frozen order) | plan validation (`frozen_tie_break_required`) |
| Isolation tier | `<tier1-cooperative \| tier2-...>` | §10 evidence |
| Clock and attribution source | `<execution-host clock; prompt-submitted confirmation is the time origin>` | UI clicks and local clocks are not the origin |

## 5. Measurement policy

Primary endpoint: for each member, the best **eligible public** candidate at that member's cutoff,
frozen under §7; then the block's primary candidate by the same public rule. The primary comparison
is the per-unit primary score between arms, reported with its direction.

Secondary endpoints (all recorded, none replaced by an aggregate):

| Endpoint | Definition |
| --- | --- |
| Valid submission rate | eligible valid results / submissions attempted, per unit |
| Time to first valid result | from the execution host's prompt-submitted confirmation to the first valid accepted result |
| Total elapsed time, per unit | includes evaluator queue wait and Board overhead |
| Tokens and cost | from actual session usage, coverage and gaps reported; Board reads/browsing included, not netted out |
| Queue wait distribution | accepted → queued → started → finished, per submission |
| Launch skew and overlap | realized start spread per group; overlap of team members |
| Board activity | raw and unique reads, per-member contributions |
| Member dispersion | per-member primary scores inside a unit, so a team average never hides one dominant member |

## 6. Analysis rule (predeclared)

* **Descriptive only.** Per-unit values, median and range per arm; no hypothesis test is reported
  as significant with fewer than `<k_min>` units per arm. Mean-of-members is not a unit aggregate.
* **"No measurable difference"** is defined as: the within-arm spread of the primary metric is at
  least the between-arm difference. It is a result, and is written as such.
* **Unknown denominators are not divided.** Where usage or cost coverage is missing, the report says
  `unknown` (or `null`) and gives no ratio. A number without a receipt is never published.
* **Dropped or aborted groups stay in the table** with their status, and any arm-level rate is
  computed over the planned unit count, not over survivors.
* **No post-hoc endpoint.** A secondary endpoint may be reported; it may not be promoted to primary
  after seeing the data.

## 7. Candidate freeze and hidden scoring

1. Each member's best eligible public candidate is frozen at that member's cutoff.
2. Each unit's primary candidate is chosen from those frozen member candidates by the same public
   rule (`earliestAccepted`, then `candidateSha256`) — identically for both arms.
3. Hidden scoring, if authorized, runs **after** the freeze, on the preselected candidates.
4. Offered selection policy: `<primary = frozen public pick | alternative, identical for both arms>`.
5. Late or drained results are archived but ineligible; draining never extends research time. The
   hidden best-of-N is never reported as if it had been the chosen candidate.

## 8. Failure, abort and missing-data policy

| Event | Predeclared handling |
| --- | --- |
| Start failure or launch-skew violation | that group is `failed`; no replacement member and no silent team-size reduction; a partial population is reported at its real size |
| Member `worker_done` before its allowance | `completion`, not a failure; the allowance still ends members that never report |
| Cutoff / watchdog / whole-trial deadline | `cutoff`; recorded with its reason and time; results after cutoff are ineligible |
| Invalid or rejected submission | counted against the valid-submission rate, retained in evidence |
| Usage unreadable | `tokens: null`, `coverage: unknown`; never `0` |
| Evaluator unconfigured (root/config env unset) | trial still runs; `evaluation` absent with a recorded gap; the report makes **no** score claim for that unit |
| Evaluator configured but unreadable, or its config no longer matches the plan pin | launch refusal (`peer_input_unreadable` / `peer_plan_invalid` `config_changed`); no sample is collected |
| Archive copy or verification failure | reported as a separate fact from release; not reported as archived |
| Stop or release unproven | retained as `unknown`; the unit is not counted as a completed sample |

No arm is dropped, no unfavourable unit is replaced, and no trial is restarted to obtain a better
score under the same unit id.

## 9. Calibration gate (T-1)

Before the first comparison sample, in the exact evaluation slots and with the pinned thread/affinity
settings:

1. re-run the selected built-in baselines, including warmup and repetition policy;
2. measure score variance at one occupied slot and at the planned multi-slot load;
3. measure queue and service time distributions under both loads;
4. compare against the predeclared noise threshold `<threshold, stated as an absolute score band
   and a relative percentage>`;
5. record host topology as observed (logical CPUs are not physical cores, `taskset` is affinity,
   not exclusive allocation).

A failed gate means fix or recalibrate first; comparison samples collected before it passes are not
part of this experiment. Calibration with hidden data stays operator-only and never enters a Worker
prompt or a Worker-visible result.

## 10. Isolation requirements

| Channel | Tier 1 requirement | Tier 2 requirement |
| --- | --- | --- |
| Worker filesystem | one clean worktree per member from the pinned scaffold; no shared readable set of candidates | separate security context per Worker; sibling worktrees, home, caches and the Git common directory unreadable across members |
| Evaluator | separate queue, hidden data and results never returned to a Worker; submitted code never imported into the trusted service process | separate trusted service **and** a disposable execution compartment; a distinct UID alone is not isolation |
| Credentials | no service/Orca/model credential in a candidate's environment | tested sanitization of subprocess environment and descriptors; inherited sudo rights addressed explicitly |
| Network | non-Board surfaces (mailbox, terminal/file APIs, other groups' metrics) not usable to compensate for missing Board data — and this is verified, not requested | network and inter-member channels tested; policy-only prohibitions labelled as such |
| Benchmark | hidden tests withheld for this trial | withheld **and** not obtainable from a public upstream checkout during the trial |

A restriction that only a prompt forbids is reported as `policy-only`, and the conclusion is
downgraded accordingly. Installing UIDs, sandboxes or service privilege changes is a separate
authorized deployment and is never an automatic fallback inside this pilot.

Today only Tier 1 is expressible: `peer_swarm.config` accepts `tier1-cooperative` alone and refuses
`tier2-enforced` with `evaluator_isolation_tier_unsupported` (`no_enforced_executor_shipped`). The
Tier 2 column above is therefore the target the deployment has to reach — code plus an approved
deployment — and selecting it is a blocked request, not a plan value. Until it exists, a filled
record can only declare Tier 1, and its conclusion is a cooperative exploratory one.

## 11. Freeze record

Before T-3, and again unchanged at report time, archive these and record their digests:

| Document | Digest |
| --- | --- |
| this pre-registration (private filled copy) | `<sha256>` |
| `plan.v1.json` as launched (canonical form) | `<sha256>` |
| evaluator config | `<sha256, equal to the plan's evaluator.configSha256>` |
| calibration report (T-1) | `<sha256>` |
| isolation verification record (T-2) | `<sha256>` |
| realized wave order and seeds (T-3) | `<sha256>` |
| selection freeze record (T-4) | `<sha256>` |

Rules: the freeze is written before any effect; a post-freeze change is a **new experiment id** with
its own record, never an edit under the old id; the private copy is read back and re-hashed after
copying, with no global `sync` in front of the check; a trial's archive lands under
`trial-<trial-id>-<slug>` through the append-only index (reverse lookup by trial, never by parsing
the directory name), with per-file `sha256` in the manifest.

## 12. Authorized inputs (blocking)

The experiment cannot start while any row is a placeholder. The runner invents no value and falls
back to no default:

| Input | Supplied by |
| --- | --- |
| Approved agent / model / effort / runtime CLI pin | private model/profile policy |
| Positive integer `max_workers`, `controllerLimit`, per-member allowance, trial deadline | explicit deployment authorization |
| Total budget and cost units, and which component enforces the stop | explicit authorization |
| One approved `start_grant` record per group, pinned by path + sha256 | start-grant minting (one grant per Run) |
| Evaluator handle: root, config path (hash pinned in the plan), adapter availability | private evaluator plan |
| Working directory and a distinct archive directory resolved on the execution host | dispatch/authorization |
| Isolation decision: Tier 1 explicitly accepted as exploratory, or Tier 2 deployment approved | explicit operator decision (Tier 2 also needs the code change §10 names) |
| `PEER_TRIAL_ARCHIVE_DIR` pin and usage binding (`PEER_TRIAL_USAGE_*`), or an accepted `unknown` usage gap | scheduler policy |
| Deadline guardian availability (`systemd-run`), or acceptance that unattended deadline enforcement is unsupported | host check, reported honestly |

## 13. Report shape

Published even when it is unfavourable, in this order:

1. **Setup** — plan hash, prompt/agent/model/scaffold pins, evaluator version and config hash, isolation
   tier and its unclosed channels, calibration verdict and measured noise, `N/T/I/k`, seeds.
2. **Per-unit table** — every planned unit with status (`completed`/`cutoff`/`failed`), primary
   score and the frozen candidate hash.
3. **Primary comparison** — per-unit values, median and range per arm, with the §6 rule applied.
4. **Secondary endpoints** — the §5 table, including queue distributions and usage coverage.
5. **Board activity** — raw/unique reads and per-member contributions, labelled exploratory.
6. **Deviations** — every departure from this document, with timestamp, reason and effect; nothing
   is removed, and a deviation that invalidates a unit is reported as invalidating it.
7. **Gaps** — missing usage, absent evaluation, unverified restriction, unavailable guardian.
8. **Conclusion** — one of: a difference in the measured direction, no measurable difference, or
   nothing can be concluded; each tied to the tier of §1 and to the unit count actually collected.

## 14. What must not appear in this repository

Private policy values, host names and paths, credentials or model keys, real Run/Task/Dispatch/
terminal/launch ids, archived evidence, hidden datasets or evaluator configurations, and any
"result" figure produced by a run this repository did not make. The public repository keeps the
method only; the filled record and its evidence stay in the approved private archive.
