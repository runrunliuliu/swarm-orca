import type { OrchestrationDb } from '../orchestration-db'
import { mailboxAddressOf, runCoordinatorKey } from '../../orchestration-caller-identity'

/**
 * A Run "has work" once a Task or Dispatch row names it. That is the promotion boundary for an
 * `auto_pane` Run (#237 Phase 2): with work it is a real Run that stays in run-list and survives
 * its pane; without work it is only the pane's mailbox address and may be retired.
 */
export function runHasOrchestrationWork(this: OrchestrationDb, runId: string): boolean {
  const row = this.db
    .prepare(
      `SELECT EXISTS(SELECT 1 FROM dispatch_contexts WHERE run_id = ?) AS has_dispatch,
              EXISTS(SELECT 1 FROM tasks WHERE run_id = ?) AS has_task`
    )
    .get(runId, runId) as { has_dispatch: number; has_task: number }
  return row.has_dispatch === 1 || row.has_task === 1
}

/**
 * Retires an `auto_pane` Run that never earned work: stamps `retired_at`, performs the same
 * unbind a coordinator change would (clear coordinator columns, bump consumer_generation, fence
 * deliveries, route unread direct mail into the Run mailbox) and returns whether it retired.
 * Manual Runs, promoted auto Runs and already-retired Runs are left untouched, so callers can
 * invoke this unconditionally for every Run a dying pane coordinated.
 */
export function retireUnpromotedAutoPaneRun(this: OrchestrationDb, runId: string): boolean {
  const run = this.getRunRaw(runId)
  if (
    !run ||
    run.legacy === 1 ||
    run.kind !== 'auto_pane' ||
    run.retired_at !== null ||
    this.runHasOrchestrationWork(runId)
  ) {
    return false
  }
  const address = mailboxAddressOf(runCoordinatorKey(run))
  if (address !== null) {
    this.routeAllUnreadDirectMessagesToRunMailbox(run.id, address)
  }
  this.db
    .prepare(
      `UPDATE runs
       SET retired_at = datetime('now'),
           coordinator_handle = NULL, coordinator_pane_key = NULL,
           coordinator_orca_session_id = NULL,
           coordinator_orca_session_id_generation = NULL,
           consumer_generation = consumer_generation + 1,
           updated_at = datetime('now')
       WHERE id = ? AND retired_at IS NULL`
    )
    .run(runId)
  this.fenceUnacknowledgedMailboxDeliveries(`run:${runId}`)
  return true
}

export type RunRetireMethods = {
  runHasOrchestrationWork: typeof runHasOrchestrationWork
  retireUnpromotedAutoPaneRun: typeof retireUnpromotedAutoPaneRun
}

export function attachRunRetire(ctor: { prototype: object }): void {
  Object.assign(ctor.prototype, {
    runHasOrchestrationWork,
    retireUnpromotedAutoPaneRun
  })
}
