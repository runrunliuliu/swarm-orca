# Automatic delivery canary runbook

Scope: the unattended delivery loop (`auto_evolve_tick` -> delivery queue ->
launch -> merge proof -> closeout/archive) on a **canary project only**. This
runbook is public-safe: it names no host, account, Run/Task/terminal id, real
remote, credential or archived evidence. Every concrete value below is a
placeholder the operator fills from private policy at run time.

Non-goals: this is not a production rollout, not a merge/deploy authorization,
and not a substitute for the per-issue acceptance evidence. A canary pass is
one bounded observation window, not proof for every project.

## 1. Canary shape

Use one disposable project whose policy can be enabled and disabled without
affecting any real queue:

- one target repo/branch/remote declared in `deliveryPolicy.target`;
- `maxConcurrent: 1`, small `maxRetries`;
- `allow` starts as `{commit, pushSource, createPr}` only — `merge`,
  `closeIssue` and `archiveAfter` stay `false` for the first window;
- a dedicated evidence archive root supplied by the host through
  `taskWorkbench.deliverArchiveRoot` (never committed to the repo);
- all agents/terminals are canary-scoped; no shared production worktree.

Expected healthy sequence per accepted request: `pending -> claimed ->
launching -> running -> verifying -> (worker delivers) -> merged -> closing ->
delivered`, with exactly one `terminal.create` and one `terminal.send` per
`opKey`/`requestKey`.

## 2. Enable / disable

Enable by writing the project `delivery-policy.json` document with
`enabled: true` and the canary `target`/`allow` above, then let the next
tick's `_sync_delivery_queue` observe it. Disable by setting `enabled: false`
(or removing `deliveryPolicy` for the manual default). A disabled policy is a
pure read: it stamps the watermark edge only, claims nothing, launches nothing
and archives nothing.

Stop conditions that must pause the canary immediately: any duplicate
`terminal.create`/`terminal.send` for one `opKey`, any merge recorded without
a proven merge fact, any closeout marked `delivered` while a required section
is missing, or any evidence archive whose read-back does not verify.

## 3. What to watch

- queue ops: one `request`, one `claim` per `requestKey`/generation; `already`
  re-entries never produce a second launch;
- launch receipt: `clientMutationId == opKey`, `orchestrationRequestId ==
  <opKey>:send`, `presentation: background`, scoped `grant` only;
- merge fact: `taskflow.sync_task_delivery` records `merged` only from
  ancestor/merged-PR/probe proof — never from a bare claim;
- closeout sections: `pr`, `merge`, `verification`, `report`, `session`,
  `evidence`, optional `workspace`; `delivered` requires `report`, `evidence`
  and `session`;
- archive: `delivery_archive.lookup` reports `archived` and re-validates the
  manifest/sealed digests; `archiveAfter` writes `isArchived` plus an
  `evidenceArchive` directory declaration through `worktree.set`.

## 4. Fault response

| Fault | Expected behavior | Operator action |
| --- | --- | --- |
| quota/capacity exhausted before claim | no claim; watermark/queue unchanged | fix capacity, re-enable; do not hand-launch around the queue |
| `terminal.create`/`send` outcome unknown | `create-unknown`/`sendOutcome=unknown`, blocked with backoff | next claim reconciles read-only (deterministic handle, `terminal.list`); never retry the lost mutation under a new id |
| `maxConcurrent` reached | additional accepted tasks stay `pending` | wait for a slot; verify only one in-flight launch per sweep |
| pause/active stop | `_sync_delivery_queue` returns before claiming | clear the stop through the scheduler resume path, then re-observe |
| tick/runtime restart | persisted intent reconciles by `opKey`+phase | confirm no second create/send; adopt only proven sessions |
| policy revoked/widened after enqueue | fresh `delivery_policy.evaluate` refuses or narrows scope | re-enqueue under the new policy; never widen a live request |
| manual path regression | manual claim/report actions still reach the same `launch_claimed`/`settle_claimed` | compare queue ops and host calls with the automated path |

## 5. Evidence split

Keep three evidence classes separate in the report:

- **offline**: unit/integration fixtures with isolated git remotes and fake
  transports (this change's `tests/core/test_auto_evolve_delivery_ad7.py`
  plus the AD3–AD6 delivery suites);
- **integration**: one bounded canary window on the canary project with the
  metrics above and fault-injection checks;
- **pending-real-host**: anything requiring the production host, real GitHub
  remote, real Orca runtime or real archive root stays explicitly pending —
  never reported as passed from fixtures.

## 6. Rollback

Set `enabled: false` (or restore the manual default), confirm no new
`delivery-queue` claims appear, and let in-flight claims finish or expire by
lease. Rollback never deletes evidence archives, never reverts a proven merge
fact and never fabricates a `delivered` state: unfinished requests remain
resumable (`blocked`/`pending_merge`) for the next authorized window.
