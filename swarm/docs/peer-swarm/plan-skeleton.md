# `peer-trial-v1` plan skeleton (the two arm shapes)

> **Status:** two synthetic example plans with D-level (offline) validation only. Nothing here was
> launched: no Run, Worker, controller terminal, model call or evaluator service exists for these
> files, and **neither file is launchable as committed** — `/srv/synthetic/...` paths and the
> repeated-hex pins that satisfy the schema on purpose name no real repository, grant or archive.
> They exist so a plan can be written, hashed and refused/validated *before* an authorized launch,
> and so the two arms cannot drift into one document by accident.
>
> They are **shape templates, not a matched batch**: the team file is one team of 2 and the
> independent file is two blocks of 2, so the two differ in `T`. A real batch fixes `N`, `T`, `I`
> and `k` in the pre-registration ([experiment-e1-prereg.md](experiment-e1-prereg.md) §3).

Files:

| File | Arm | Shape |
| --- | --- | --- |
| [peer-trial-plan-team.example.json](../../examples/peer-trial-plan-team.example.json) | Board ON (team) | 2 members in **one** group → 1 Run, 1 grant, 2 worktrees |
| [peer-trial-plan-independent.example.json](../../examples/peer-trial-plan-independent.example.json) | Board OFF (best-of-N) | 4 members in **4** groups → 4 Runs, 4 grants, 4 worktrees |

## 1. Why a batch is two plan documents, not one

`board.enabled` is a **plan-global** boolean, and `plan.validate` enforces the shape each value
implies:

* `true` requires the widest group to fit `limits.maxWorkers` (`team_must_fit_concurrently`) — a team
  admitted through fewer slots would be a team that never overlapped;
* `false` requires **every member to be its own group** (`board_off_member_must_be_its_own_group`),
  because Board OFF means one Run per independent peer.

So one plan cannot describe both arms, and a best-of-N *block* is an analysis grouping, not a Run.
`examples/…-independent.example.json` keeps the block in the ids only (`block-b1-1`,
`block-b1-2` → block `b1`); nothing in the plan or the Runner binds the block, and the report must
derive it from the pre-registered naming, never from a Run.

`plan.resolved()` recomputes the counts the bridge also reports, so a fill-in error is visible as a
number instead of a hope:

```bash
python3 -c "import json,sys; from peer_swarm import plan; \
print(plan.resolved(plan.validate(json.load(open(sys.argv[1])))))" examples/peer-trial-plan-team.example.json
# {'peers': 2, 'runs': 1, 'worktrees': 2, 'workerLimit': 2, 'controllerLimit': 2, 'controllerCapacity': 1}
```

## 2. The two hashes a plan must carry

| Field | Over what | How to compute |
| --- | --- | --- |
| `task.promptSha256` | the exact prompt string in `task.prompt` | `python3 -c "from peer_swarm.plan import prompt_hash; print(prompt_hash(open('prompt.txt').read()))"` |
| `evaluator.configSha256` | the canonical form of the evaluator config document | `python3 -c "import json; from peer_swarm import config; print(config.config_hash(json.load(open('evcfg.json'))))"` |

Both are re-checked where they matter: the plan refuses a mismatched prompt
(`peer_plan_invalid/prompt_hash_mismatch`), and the Runner refuses an evaluator config that no
longer hashes to the plan's pin (`peer_plan_invalid/config_changed`). Change the prompt or the
config and the hash changes with it — never edit one side.

The committed pair is self-consistent: both example plans pin
[peer-evaluator-config.example.json](../../examples/peer-evaluator-config.example.json), and a test
recomputes that hash instead of trusting the literal.

## 3. Fields a private fill-in must decide

| Field | Decided by | Offline check |
| --- | --- | --- |
| `trialId` | the pre-registered experiment/batch id | string, ≤128 |
| `task.prompt` / `promptSha256` | the frozen prompt | hash match |
| `runtime.cli` / `runtime.agent` / `runtime.model` / `runtime.effort` / `runtime.backendVariant` | approved pin; `cli` is an executable **name** on `PATH`, `agent` and `model` are **required**, `backendVariant` is Trae-only and `effort` is not applicable to Pi | fail-closed checks (`profile_replaced`, `identifier_required`, `backend_variant_unsupported`, `backend_variant_agent_not_applicable`, `effort_agent_not_applicable`); the per-model option ladder is the runtime's check at dispatch |
| `baseline.repo` / `baseSha` / `scaffoldSha` | resolved on the execution host | absolute path, 40-hex |
| `members[].memberId` / `group` / `order` | the arm structure of §1 | unique ids and seats |
| `members[].grantRef.path` / `.sha256` | one `start_grant` record **per group** | absolute path, 64-hex; the file is read and re-hashed at launch |
| `limits.maxWorkers` / `controllerLimit` | deployment authorization (`maxWorkers ≥ N` for Board ON) | ranges |
| `limits.perWorkerDurationMs` / `trialDeadlineAt` | authorization; deadline absolute UTC | deadline must be in the future at admission |
| `budget.maxSubmissions` / `maxCostUnits` | authorization (per member / aggregate) | ranges |
| `evaluator.adapter` / `version` / `configSha256` | the private evaluator plan | shape only; the adapter registry is checked at launch (`for_evaluator`), not offline |
| `selection.direction` / `tieBreak` | pre-registered rule | tie break is frozen to `earliestAccepted`, `candidateSha256` |

## 4. What offline validation does not prove

`plan.validate` is a document check. A plan that validates still fails, by name, for reasons only
the execution host can answer:

| Not proven offline | Refusal at launch |
| --- | --- |
| the grant file exists and still hashes to its pin | `peer_plan_invalid` / `pin_changed` |
| the archive root is configured | `peer_archive_unconfigured` |
| the evaluator root/config are unset | `evaluation` absent + `evaluator_unconfigured` gap (the trial still runs) |
| the pinned scaffold cannot be copied (bad `scaffoldSha`, over the evaluator's file/byte bounds, a symlink) or the store refuses registration | `evaluation` absent + `evaluator_registration_failed` gap with the store's own code (the trial still runs; a Worker `submit` then reports `evaluator_trial_unknown`) |
| a Worker has no binding in its own worktree | its `submit` is `evaluator_binding_missing`; the trial's other members are unaffected |
| the evaluator root/config are set but unreadable, or the config no longer matches the plan pin | `peer_input_unreadable`, or `peer_plan_invalid` / `config_changed`; no trial starts |
| `runtime.cli` resolves and the control plane answers | native refusal through the `peer_*` codes |
| a clean worktree can be provisioned from the pinned scaffold, and the runtime resolves its terminal selector | `peer_worktree_conflict`, `peer_worktree_dirty`, `peer_worktree_not_ready`, `peer_provision_*` |
| a deadline guardian exists | `peer_guardian_unsupported` |
| the isolation tier can be honoured | `tier1-cooperative` is the only tier this build can declare; `tier2-enforced` is refused `evaluator_isolation_tier_unsupported` |

Offline validation is therefore a **precondition check on the document**, never "this plan would
run". A launch needs the separate authorization listed in
[experiment-e1-prereg.md](experiment-e1-prereg.md) §12.
## 5. Copy rules

* Replace `task.prompt` **and** `task.promptSha256` together.
* **Team arm (Board ON):** `task.prompt` is the raw task prompt followed by
  [the fixed short Board usage block](worker-board-block.md) verbatim, and `promptSha256` is recomputed
  over that concatenation. **Board-OFF arm:** the raw prompt only. The block is the sole prompt delta
  the pre-registration allows, so anything else added for one arm is a recorded deviation.
* One grant per group: a team shares one `grantRef`; every independent member needs its own.
* Keep the two arms in two documents. Changing `board.enabled` alone is refused in the Board-OFF
  direction (`board_off_member_must_be_its_own_group`) — the members have to be re-grouped too.
* The plan is hashed as launched (`planSha256`); a post-freeze edit is a different plan, not a
  correction.
