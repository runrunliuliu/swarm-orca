import { z } from 'zod'
import type { OrchestrationDb } from './orchestration-db'

/** The two effects the operator fallback may take. Everything else stays owner-only. */
export type StrictOperatorActionKind = 'stop' | 'release'
export type StrictOperatorCallerClass = 'mobile' | 'runtime' | 'undeclared'

const RecordedRow = z.object({
  seq: z.number(),
  action_id: z.string(),
  phase: z.enum(['intent', 'outcome']),
  run_id: z.string(),
  dispatch_id: z.string(),
  action: z.enum(['stop', 'release']),
  actor: z.string(),
  reason: z.string(),
  caller_class: z.string(),
  coordinator_authority: z.string(),
  mutation_request_id: z.string().nullable(),
  receipt: z.string(),
  recorded_at: z.string()
})

export type StrictOperatorActionRecord = {
  seq: number
  actionId: string
  phase: 'intent' | 'outcome'
  runId: string
  dispatchId: string
  action: StrictOperatorActionKind
  actor: string
  reason: string
  callerClass: string
  coordinatorAuthority: string
  mutationRequestId: string | null
  receipt: unknown
  recordedAt: string
}

export type StrictOperatorActionIdentity = {
  actionId: string
  runId: string
  dispatchId: string
  action: StrictOperatorActionKind
  actor: string
  reason: string
  callerClass: StrictOperatorCallerClass
  /** What the runtime observed about the pinned owner when it admitted the request. */
  coordinatorAuthority: 'lost'
  mutationRequestId: string | null
}

function insertRecord(
  db: OrchestrationDb,
  identity: StrictOperatorActionIdentity,
  phase: 'intent' | 'outcome',
  receipt: unknown
): string {
  const recordedAt = new Date().toISOString()
  db.db
    .prepare(
      `INSERT INTO strict_run_operator_actions
        (action_id, phase, run_id, dispatch_id, action, actor, reason, caller_class,
         coordinator_authority, mutation_request_id, receipt, recorded_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      identity.actionId,
      phase,
      identity.runId,
      identity.dispatchId,
      identity.action,
      identity.actor,
      identity.reason,
      identity.callerClass,
      identity.coordinatorAuthority,
      identity.mutationRequestId,
      JSON.stringify({ ...identity, phase, ...(phase === 'outcome' ? { outcome: receipt } : {}) }),
      recordedAt
    )
  return recordedAt
}

/** Written before the first process or release effect, so a crash still leaves who asked and why. */
export function recordStrictOperatorActionIntent(
  this: OrchestrationDb,
  identity: StrictOperatorActionIdentity
): string {
  return insertRecord(this, identity, 'intent', null)
}

/** The outcome row never replaces the intent: both survive for a later reader. */
export function recordStrictOperatorActionOutcome(
  this: OrchestrationDb,
  identity: StrictOperatorActionIdentity,
  outcome: unknown
): string {
  return insertRecord(this, identity, 'outcome', outcome)
}

export function listStrictOperatorActions(
  this: OrchestrationDb,
  runId: string
): StrictOperatorActionRecord[] {
  const rows = z
    .array(RecordedRow)
    .parse(
      this.db
        .prepare('SELECT * FROM strict_run_operator_actions WHERE run_id = ? ORDER BY seq ASC')
        .all(runId)
    )
  return rows.map((row) => ({
    seq: row.seq,
    actionId: row.action_id,
    phase: row.phase,
    runId: row.run_id,
    dispatchId: row.dispatch_id,
    action: row.action,
    actor: row.actor,
    reason: row.reason,
    callerClass: row.caller_class,
    coordinatorAuthority: row.coordinator_authority,
    mutationRequestId: row.mutation_request_id,
    receipt: JSON.parse(row.receipt),
    recordedAt: row.recorded_at
  }))
}

export type StrictOperatorRecoveryAuditMethods = {
  recordStrictOperatorActionIntent: typeof recordStrictOperatorActionIntent
  recordStrictOperatorActionOutcome: typeof recordStrictOperatorActionOutcome
  listStrictOperatorActions: typeof listStrictOperatorActions
}

export function attachStrictOperatorRecoveryAudit(ctor: { prototype: object }): void {
  Object.assign(ctor.prototype, {
    recordStrictOperatorActionIntent,
    recordStrictOperatorActionOutcome,
    listStrictOperatorActions
  })
}
