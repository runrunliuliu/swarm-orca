import { z } from 'zod'
import type { OrchestrationDb } from './db'
import { OrchestrationError } from './orchestration-error'

export function strictRetirementInventory(db: OrchestrationDb, runId: string) {
  const tasks = db.db.prepare('SELECT * FROM tasks WHERE run_id = ? ORDER BY id').all(runId)
  const dispatches = db.db
    .prepare('SELECT * FROM dispatch_contexts WHERE run_id = ? ORDER BY id')
    .all(runId)
  const workers = db.db
    .prepare(`SELECT w.* FROM worker_dispatches w JOIN dispatch_contexts d
    ON d.id = w.dispatch_id WHERE d.run_id = ? ORDER BY w.dispatch_id`)
    .all(runId)
  const resources = db.db
    .prepare(`SELECT r.* FROM worker_terminal_resources r
    JOIN dispatch_contexts d ON d.id = r.owner_dispatch_id WHERE d.run_id = ? ORDER BY r.id`)
    .all(runId)
  const gates = db.db
    .prepare('SELECT * FROM decision_gates WHERE run_id = ? ORDER BY id')
    .all(runId)
  return { tasks, dispatches, workers, resources, gates }
}

const SETTLED_TASK_STATUS: readonly string[] = ['completed', 'failed']
const SETTLED_DISPATCH_STATUS: readonly string[] = ['completed', 'failed', 'circuit_broken']
const SETTLED_WORKER_STATES: readonly string[] = ['failed', 'succeeded', 'stopped', 'abandoned']
const UNSETTLED_RESOURCE_RELEASE_STATES: readonly string[] = ['requested', 'releasing', 'unknown']

const TaskRow = z.object({ id: z.string(), status: z.string() })
const DispatchRow = z.object({
  id: z.string(),
  status: z.string(),
  task_id: z.string().nullable(),
  process_incarnation: z.string().nullable(),
  host_scope: z.string().nullable()
})
const GateRow = z.object({ id: z.string(), status: z.string() })
const WorkerRow = z.object({
  dispatch_id: z.string(),
  state: z.string(),
  agent_terminal_handle: z.string().nullable()
})
const ResourceRow = z.object({
  id: z.string(),
  owner_dispatch_id: z.string(),
  // Written only as `JSON.stringify(string[])`; a hand-edited row fails loudly here rather than
  // silently dropping a Dispatch that once owned the terminal.
  prior_owner_dispatch_ids: z.string(),
  terminal_handle: z.string(),
  ownership_state: z.string(),
  release_state: z.string(),
  retained_reason: z.string().nullable(),
  process_incarnation: z.string().nullable(),
  host_scope: z.string().nullable()
})

export type StrictRetirementInventory = ReturnType<typeof strictRetirementInventory>
type Rows = {
  tasks: z.infer<typeof TaskRow>[]
  dispatches: z.infer<typeof DispatchRow>[]
  gates: z.infer<typeof GateRow>[]
  workers: z.infer<typeof WorkerRow>[]
  resources: z.infer<typeof ResourceRow>[]
}

function rowsOf(inventory: StrictRetirementInventory): Rows {
  return {
    tasks: z.array(TaskRow).parse(inventory.tasks),
    dispatches: z.array(DispatchRow).parse(inventory.dispatches),
    gates: z.array(GateRow).parse(inventory.gates),
    workers: z.array(WorkerRow).parse(inventory.workers),
    resources: z.array(ResourceRow).parse(inventory.resources)
  }
}

/**
 * One reason the Run cannot retire yet, plus the exact commands that clear it.
 *
 * A refusal that only repeats "not settled" leaves the caller with no legal next action, which is
 * how a settled Run ended up wedged behind a terminal nobody could close. Every blocker therefore
 * carries what to run, not just what is wrong.
 *
 * Invariant for `nextSteps` at every level (a blocker entry, a refusal's `data.nextSteps`, a stored
 * retirement receipt's `nextSteps`): a step is executable at the moment that response is produced,
 * and only then. A blocker entry or an unretired refusal may therefore name `worker-release`; a
 * retirement receipt may not, because the same transaction that writes it also stores the fence
 * that refuses it. A saved refusal read after the Run retired is stale advice for that reason:
 * re-run the refusal instead of following the old list.
 */
export type StrictRetirementBlocker = {
  kind: 'task' | 'dispatch' | 'gate' | 'worker' | 'resource'
  /** Task, Dispatch, gate, or owner-Dispatch id the caller has to act on. */
  id: string
  state: string
  resourceId?: string
  nextSteps: string[]
}

function workerNextSteps(runId: string, dispatchId: string): string[] {
  return [
    `orca orchestration worker-list --run ${runId} --json`,
    `orca orchestration worker-show --dispatch ${dispatchId} --json`,
    `orca orchestration worker-stop --dispatch ${dispatchId} --json`,
    `orca orchestration worker-abandon --dispatch ${dispatchId} --json`
  ]
}

/**
 * The reclaim steps for a blocker, which by definition is reported on a Run that is NOT retired yet.
 *
 * Usable only there. `orchestration.workerRelease` is an orchestration mutation, and retirement
 * stores the fence that refuses every later mutation on the Run, so the same command inside a
 * retirement receipt would be advice the server rejects (see `retiredResidualSteps` in
 * `rpc/methods/orchestration/runs/strict-run-retire.ts`).
 */
function releaseNextSteps(runId: string, dispatchId: string): string[] {
  return [
    `orca orchestration worker-show --dispatch ${dispatchId} --json`,
    `orca orchestration worker-release --dispatch ${dispatchId} --json`,
    `orca orchestration worker-list --run ${runId} --json`
  ]
}

/**
 * Settlement and resource-release state decide retirement; process liveness is recorded separately
 * (see `strictRetirementProcesses`). A settled Worker whose background surface is still alive can
 * no longer act on the Run, so it must not block retirement — that refusal, paired with
 * `worker-list --terminal-state reclaimable` reporting zero rows, was the deadlock in issue #69.
 * What still blocks is work that has not settled, because that Worker may still be acting.
 */
export function strictRetirementBlockers(
  inventory: StrictRetirementInventory,
  runId: string
): StrictRetirementBlocker[] {
  const rows = rowsOf(inventory)
  const blockers: StrictRetirementBlocker[] = []
  for (const task of rows.tasks) {
    if (SETTLED_TASK_STATUS.includes(task.status)) {
      continue
    }
    const dispatch = rows.dispatches.find((row) => row.task_id === task.id)
    blockers.push({
      kind: 'task',
      id: task.id,
      state: task.status,
      nextSteps: dispatch
        ? workerNextSteps(runId, dispatch.id)
        : [
            `orca orchestration task-update --id ${task.id} --status failed --result cancelled --json`
          ]
    })
  }
  for (const dispatch of rows.dispatches) {
    if (SETTLED_DISPATCH_STATUS.includes(dispatch.status)) {
      continue
    }
    blockers.push({
      kind: 'dispatch',
      id: dispatch.id,
      state: dispatch.status,
      nextSteps: workerNextSteps(runId, dispatch.id)
    })
  }
  for (const gate of rows.gates) {
    if (gate.status !== 'pending') {
      continue
    }
    blockers.push({
      kind: 'gate',
      id: gate.id,
      state: gate.status,
      nextSteps: [
        `orca orchestration gate-list --run ${runId} --status pending --json`,
        `orca orchestration gate-resolve --id ${gate.id} --resolution <text> --json`
      ]
    })
  }
  for (const worker of rows.workers) {
    if (SETTLED_WORKER_STATES.includes(worker.state)) {
      continue
    }
    blockers.push({
      kind: 'worker',
      id: worker.dispatch_id,
      state: worker.state,
      nextSteps: workerNextSteps(runId, worker.dispatch_id)
    })
  }
  for (const resource of rows.resources) {
    if (!UNSETTLED_RESOURCE_RELEASE_STATES.includes(resource.release_state)) {
      continue
    }
    blockers.push({
      kind: 'resource',
      id: resource.owner_dispatch_id,
      resourceId: resource.id,
      state: resource.release_state,
      nextSteps: releaseNextSteps(runId, resource.owner_dispatch_id)
    })
  }
  return blockers
}

/** How many blockers a refusal names, and how many steps it offers: the shared refusal budget. */
export const MAX_NAMED_BLOCKERS = 5
export const MAX_NEXT_STEPS = 6

function describeBlockers(blockers: readonly StrictRetirementBlocker[]): string {
  const named = blockers
    .slice(0, MAX_NAMED_BLOCKERS)
    .map((blocker) => `${blocker.kind} ${blocker.id} (${blocker.state})`)
    .join(', ')
  const rest = blockers.length - MAX_NAMED_BLOCKERS
  return rest > 0 ? `${named} and ${rest} more` : named
}

export function assertStrictRetirementSettled(inventory: StrictRetirementInventory, runId: string) {
  const blockers = strictRetirementBlockers(inventory, runId)
  if (blockers.length === 0) {
    return
  }
  throw new OrchestrationError(
    'strict_coordinator_required',
    `Run ${runId}: settle ${describeBlockers(blockers)} before retirement. ` +
      'Only unsettled work blocks retirement; a settled Worker whose surface is still alive does not. ' +
      'Drive its Coordinator; do not take over or retry as another role.',
    {
      runId,
      blockers: blockers.map(({ kind, id, state, resourceId }) => ({
        kind,
        id,
        state,
        ...(resourceId ? { resourceId } : {})
      })),
      nextSteps: [...new Set(blockers.flatMap((blocker) => blocker.nextSteps))].slice(
        0,
        MAX_NEXT_STEPS
      )
    }
  )
}

/** A Worker process identity worth asking the execution host about. */
export type StrictRetirementProcess = {
  dispatchId: string | null
  resourceId: string | null
  processIncarnation: string
  hostScope: string
}

/**
 * Historical rows may predate host scope or process incarnation. That is missing evidence about a
 * process, not an unsettled Worker, so it is reported instead of refusing: the old refusal here
 * blocked retirement over a probe that could not be made and changed nothing about safety.
 */
export function strictRetirementProcesses(inventory: StrictRetirementInventory): {
  processes: StrictRetirementProcess[]
  unidentified: { dispatchIds: string[]; resourceIds: string[] }
} {
  const rows = rowsOf(inventory)
  const unidentified: { dispatchIds: string[]; resourceIds: string[] } = {
    dispatchIds: [],
    resourceIds: []
  }
  const byIdentity = new Map<string, StrictRetirementProcess>()
  const add = (
    row: {
      process_incarnation: string | null
      host_scope: string | null
    },
    owner: { dispatchId: string | null; resourceId: string | null },
    missing: string[]
  ) => {
    if (!row.process_incarnation || !row.host_scope) {
      missing.push(owner.dispatchId ?? owner.resourceId!)
      return
    }
    const key = JSON.stringify([row.process_incarnation, row.host_scope])
    const known = byIdentity.get(key)
    if (known) {
      known.dispatchId ??= owner.dispatchId
      known.resourceId ??= owner.resourceId
      return
    }
    byIdentity.set(key, {
      ...owner,
      processIncarnation: row.process_incarnation,
      hostScope: row.host_scope
    })
  }
  for (const dispatch of rows.dispatches) {
    add(dispatch, { dispatchId: dispatch.id, resourceId: null }, unidentified.dispatchIds)
  }
  for (const resource of rows.resources) {
    add(resource, { dispatchId: null, resourceId: resource.id }, unidentified.resourceIds)
  }
  return { processes: [...byIdentity.values()], unidentified }
}

/** What the execution host said about one recorded process at retirement time. */
export type StrictRetirementProcessLiveness = StrictRetirementProcess & {
  verdict: 'live' | 'exited' | 'unverifiable'
}

/**
 * How a residual surface got past retirement, which is what an owner may still do about it.
 *
 * `retained` is a decision: a release ran (or a takeover was recorded) and deliberately kept the
 * pane. `neverReleased` is a gap: no release ever reached this surface before the Run retired, so
 * closing the pane now cannot repair the record either. Collapsing the two into one boolean is what
 * made the old `residualTerminalsReleasable: false` unreadable — it could not say which one it was.
 */
export type StrictRetirementResidualSettlement = 'retained' | 'never_released'

/**
 * A terminal retirement leaves behind, recorded so the decision is auditable.
 *
 * It is a record, not a worklist. The call that stores this receipt is the same one that stores the
 * fence refusing `orchestration.workerRelease` on the Run, so the command that would reclaim this
 * surface stops working at the moment the receipt starts naming it (issue #69: a next step the
 * server rejects). The handler therefore gives each entry a `releaseRefusedAfterRetirement` block
 * (evidence, next to the code that rejects it) plus executable read-only `nextSteps`, and never a
 * reclaim command a caller could copy.
 *
 * Closing the pane is not that reclaim, and retirement does not forbid it. Because the Dispatch is
 * settled and this receipt is already stored, a close can no longer manufacture a settlement, so it
 * is the one physical stop left — see the entry's `ownerAction`, which states the command and that
 * it settles nothing.
 */
export type StrictRetirementResidualTerminal = {
  dispatchId: string
  resourceId: string | null
  terminalHandle: string | null
  releaseState: string
  retainedReason: string | null
  settlement: StrictRetirementResidualSettlement
}

export function strictRetirementResidualTerminals(
  inventory: StrictRetirementInventory
): StrictRetirementResidualTerminal[] {
  const rows = rowsOf(inventory)
  const residual: StrictRetirementResidualTerminal[] = []
  for (const resource of rows.resources) {
    // Both spellings of "already released": the release state, and an ownership handed back.
    // Neither is work the Coordinator still owes.
    if (resource.release_state === 'released' || resource.ownership_state === 'released') {
      continue
    }
    residual.push({
      dispatchId: resource.owner_dispatch_id,
      resourceId: resource.id,
      terminalHandle: resource.terminal_handle,
      releaseState: resource.release_state,
      retainedReason: resource.retained_reason,
      settlement: resource.release_state === 'retained' ? 'retained' : 'never_released'
    })
  }
  // A Worker row is a gap only when no resource row accounts for its Dispatch. A normal
  // `worker-release` settles the resource row (`released`/`released`) and never clears
  // `worker_dispatches.agent_terminal_handle`, so comparing against `residual` — which has already
  // dropped released rows above — reported every properly released worker as `never_released` and
  // refused the retirement of a Run that had done nothing wrong. A Dispatch whose terminal was
  // handed on is accounted for by the row that now owns it (`prior_owner_dispatch_ids`).
  const recorded = new Set(
    rows.resources.flatMap((resource) => [
      resource.owner_dispatch_id,
      ...z.array(z.string()).parse(JSON.parse(resource.prior_owner_dispatch_ids))
    ])
  )
  for (const worker of rows.workers) {
    if (!worker.agent_terminal_handle || recorded.has(worker.dispatch_id)) {
      continue
    }
    residual.push({
      dispatchId: worker.dispatch_id,
      resourceId: null,
      terminalHandle: worker.agent_terminal_handle,
      releaseState: 'unrecorded',
      retainedReason: null,
      settlement: 'never_released'
    })
  }
  return residual
}
