import { z } from 'zod'
import type { OrchestrationDb } from './orchestration-db'
import type {
  PeerTrialLaunchState,
  PeerTrialPlan,
  PeerTrialRef,
  PeerTrialSupervision
} from '../../../../shared/peer-trial'
import { generateId } from './generated-id'

const refSchema = z.object({ path: z.string(), sha256: z.string() })

const supervisionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('none') }),
  z.object({
    kind: z.literal('process-group'),
    pid: z.number().int().positive(),
    startTicks: z.string().nullable()
  })
])

const rowSchema = z.object({
  launch_id: z.string(),
  idempotency_key: z.string(),
  plan_sha256: z.string(),
  plan_json: z.string(),
  working_dir: z.string(),
  archive_dir: z.string(),
  authorization_refs: z.string(),
  state: z.enum(['launching', 'accepted', 'launch_failed']),
  failure_reason: z.string().nullable(),
  state_dir: z.string().nullable(),
  scheduler_argv: z.string().nullable(),
  supervision_json: z.string().nullable(),
  scheduler_started_at: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string()
})

const stopRowSchema = z.object({
  launch_id: z.string(),
  idempotency_key: z.string(),
  reason: z.string(),
  accepted_at: z.string(),
  delivery: z.literal('sent')
})

/** `launching` is the window between the durable record and the scheduler's first observation. */
export type PeerTrialLaunchRecord = {
  launchId: string
  idempotencyKey: string
  planSha256: string
  plan: PeerTrialPlan
  workingDir: string
  archiveDir: string
  authorizationRefs: PeerTrialRef[]
  state: PeerTrialLaunchState | 'launching'
  failureReason: string | null
  stateDir: string | null
  schedulerArgv: string[] | null
  supervision: PeerTrialSupervision | null
  schedulerStartedAt: string | null
  createdAt: string
  updatedAt: string
}

export type PeerTrialStopRequest = {
  launchId: string
  idempotencyKey: string
  reason: string
  acceptedAt: string
  delivery: 'sent'
}

function toRecord(row: unknown): PeerTrialLaunchRecord {
  const parsed = rowSchema.parse(row)
  return {
    launchId: parsed.launch_id,
    idempotencyKey: parsed.idempotency_key,
    planSha256: parsed.plan_sha256,
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: this text was written from a plan this module hashed and validated; the caller re-validates before using it.
    plan: JSON.parse(parsed.plan_json) as PeerTrialPlan,
    workingDir: parsed.working_dir,
    archiveDir: parsed.archive_dir,
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: stored as the refs array the launch validated, re-checked by zod below.
    authorizationRefs: z.array(refSchema).parse(JSON.parse(parsed.authorization_refs)),
    state: parsed.state,
    failureReason: parsed.failure_reason,
    stateDir: parsed.state_dir,
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: written from the argv this module spawned; used for audit only.
    schedulerArgv: parsed.scheduler_argv ? (JSON.parse(parsed.scheduler_argv) as string[]) : null,
    supervision: parsed.supervision_json
      ? supervisionSchema.parse(JSON.parse(parsed.supervision_json))
      : null,
    schedulerStartedAt: parsed.scheduler_started_at,
    createdAt: parsed.created_at,
    updatedAt: parsed.updated_at
  }
}

export type PeerTrialLaunchInput = {
  idempotencyKey: string
  planSha256: string
  plan: PeerTrialPlan
  workingDir: string
  archiveDir: string
  authorizationRefs: PeerTrialRef[]
}

/**
 * Record the launch, or return the one this idempotency key already names.
 *
 * Insert-then-read, not read-then-insert: two concurrent calls with one key must both end up on the
 * same row, and the loser must report that the effects were already applied.
 */
export function createPeerTrialLaunch(
  this: OrchestrationDb,
  input: PeerTrialLaunchInput
): { record: PeerTrialLaunchRecord; created: boolean } {
  const now = new Date().toISOString()
  const created = this.db
    .prepare(
      `INSERT INTO peer_trial_launches (
         launch_id, idempotency_key, plan_sha256, plan_json, working_dir, archive_dir,
         authorization_refs, state, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 'launching', ?, ?)
       ON CONFLICT(idempotency_key) DO NOTHING`
    )
    .run(
      generateId('peertrial'),
      input.idempotencyKey,
      input.planSha256,
      JSON.stringify(input.plan),
      input.workingDir,
      input.archiveDir,
      JSON.stringify(input.authorizationRefs),
      now,
      now
    )
  const record = this.findPeerTrialLaunchByKey(input.idempotencyKey)
  if (!record) {
    throw new Error('peer_launch_record_missing')
  }
  return { record, created: created.changes === 1 }
}

export function findPeerTrialLaunchByKey(
  this: OrchestrationDb,
  idempotencyKey: string
): PeerTrialLaunchRecord | null {
  const row = this.db
    .prepare('SELECT * FROM peer_trial_launches WHERE idempotency_key = ?')
    .get(idempotencyKey)
  return row ? toRecord(row) : null
}

export function readPeerTrialLaunch(
  this: OrchestrationDb,
  launchId: string
): PeerTrialLaunchRecord | null {
  const row = this.db.prepare('SELECT * FROM peer_trial_launches WHERE launch_id = ?').get(launchId)
  return row ? toRecord(row) : null
}

/**
 * The row parser the paged catalogue reuses. It stays the single place a stored row becomes a
 * record, so the list cannot drift from `peerStatus` about what a launch record is.
 */
export function decodePeerTrialLaunchRow(row: unknown): PeerTrialLaunchRecord {
  return toRecord(row)
}

/**
 * A launch that has not been stopped and has not failed still covers this plan. That is what makes
 * a second `peerLaunch` for the same plan a `peer_launch_exists` rather than a second population.
 */
export function findActivePeerTrialLaunchByPlan(
  this: OrchestrationDb,
  planSha256: string,
  workingDir: string
): PeerTrialLaunchRecord | null {
  const row = this.db
    .prepare(
      `SELECT * FROM peer_trial_launches AS launches
        WHERE launches.plan_sha256 = ? AND launches.working_dir = ?
          AND launches.state = 'accepted'
          AND NOT EXISTS (
            SELECT 1 FROM peer_trial_stop_requests AS stops
             WHERE stops.launch_id = launches.launch_id
          )
        ORDER BY launches.created_at DESC LIMIT 1`
    )
    .get(planSha256, workingDir)
  return row ? toRecord(row) : null
}

export function markPeerTrialLaunchAccepted(
  this: OrchestrationDb,
  launchId: string,
  started: {
    stateDir: string
    schedulerArgv: string[]
    supervision: PeerTrialSupervision
    startedAt: string
  }
): PeerTrialLaunchRecord {
  this.db
    .prepare(
      `UPDATE peer_trial_launches
          SET state = 'accepted', state_dir = ?, scheduler_argv = ?, supervision_json = ?,
              scheduler_started_at = ?, updated_at = ?
        WHERE launch_id = ?`
    )
    .run(
      started.stateDir,
      JSON.stringify(started.schedulerArgv),
      JSON.stringify(started.supervision),
      started.startedAt,
      new Date().toISOString(),
      launchId
    )
  const record = this.readPeerTrialLaunch(launchId)
  if (!record) {
    throw new Error('peer_launch_record_missing')
  }
  return record
}

export function markPeerTrialLaunchFailed(
  this: OrchestrationDb,
  launchId: string,
  reason: string
): void {
  this.db
    .prepare(
      `UPDATE peer_trial_launches
          SET state = 'launch_failed', failure_reason = ?, updated_at = ?
        WHERE launch_id = ?`
    )
    .run(reason.slice(0, 2000), new Date().toISOString(), launchId)
}

export function recordPeerTrialStopRequest(
  this: OrchestrationDb,
  request: { launchId: string; idempotencyKey: string; reason: string; delivery: 'sent' }
): { request: PeerTrialStopRequest; replayed: boolean } {
  const inserted = this.db
    .prepare(
      `INSERT INTO peer_trial_stop_requests (launch_id, idempotency_key, reason, accepted_at, delivery)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(launch_id, idempotency_key) DO NOTHING`
    )
    .run(
      request.launchId,
      request.idempotencyKey,
      request.reason.slice(0, 4000),
      new Date().toISOString(),
      request.delivery
    )
  const stored = this.readPeerTrialStopRequest(request.launchId)
  if (!stored) {
    throw new Error('peer_stop_record_missing')
  }
  return { request: stored, replayed: inserted.changes === 0 }
}

/** The first accepted request is the one the trial is stopping for; later ones are replays. */
export function readPeerTrialStopRequest(
  this: OrchestrationDb,
  launchId: string
): PeerTrialStopRequest | null {
  const row = this.db
    .prepare(
      `SELECT * FROM peer_trial_stop_requests WHERE launch_id = ? ORDER BY accepted_at ASC, rowid ASC LIMIT 1`
    )
    .get(launchId)
  if (!row) {
    return null
  }
  const parsed = stopRowSchema.parse(row)
  return {
    launchId: parsed.launch_id,
    idempotencyKey: parsed.idempotency_key,
    reason: parsed.reason,
    acceptedAt: parsed.accepted_at,
    delivery: parsed.delivery
  }
}

export type PeerTrialStoreMethods = {
  createPeerTrialLaunch: typeof createPeerTrialLaunch
  findPeerTrialLaunchByKey: typeof findPeerTrialLaunchByKey
  readPeerTrialLaunch: typeof readPeerTrialLaunch
  findActivePeerTrialLaunchByPlan: typeof findActivePeerTrialLaunchByPlan
  markPeerTrialLaunchAccepted: typeof markPeerTrialLaunchAccepted
  markPeerTrialLaunchFailed: typeof markPeerTrialLaunchFailed
  recordPeerTrialStopRequest: typeof recordPeerTrialStopRequest
  readPeerTrialStopRequest: typeof readPeerTrialStopRequest
}

export function attachPeerTrialStore(ctor: { prototype: object }): void {
  Object.assign(ctor.prototype, {
    createPeerTrialLaunch,
    findPeerTrialLaunchByKey,
    readPeerTrialLaunch,
    findActivePeerTrialLaunchByPlan,
    markPeerTrialLaunchAccepted,
    markPeerTrialLaunchFailed,
    recordPeerTrialStopRequest,
    readPeerTrialStopRequest
  })
}
