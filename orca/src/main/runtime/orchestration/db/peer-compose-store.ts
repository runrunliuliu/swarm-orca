import { z } from 'zod'
import type { PeerComposeDraftBody, PeerComposeGap } from '../../../../shared/peer-compose'
import { PeerComposeDraftBodySchema } from '../../../../shared/peer-compose'
import type { OrchestrationDb } from './orchestration-db'
import { generateId } from './generated-id'

/**
 * Draft / snapshot / operation storage for `orchestration.peer-compose.v1` (issue #168).
 *
 * Every write here is a host fact: the draft is the task, the snapshot is what was approved, the
 * operation is the idempotent attempt. `claimPeerComposeOperation` is the only place a confirm can
 * acquire permission to touch directories or start the scheduler, and it does so by resolving
 * *all* same-revision attempts to one row — including a different `operationId`, which is the
 * "two windows signed the same revision" case the issue calls out.
 */

const draftRowSchema = z.object({
  draft_id: z.string(),
  repo_id: z.string(),
  revision: z.number().int().min(1),
  body_json: z.string(),
  task_sha256: z.string(),
  created_at: z.string(),
  updated_at: z.string()
})

const operationRowSchema = z.object({
  operation_id: z.string(),
  draft_id: z.string(),
  revision: z.number().int(),
  payload_sha256: z.string(),
  state: z.enum(['pending', 'completed', 'failed']),
  launch_id: z.string().nullable(),
  plan_sha256: z.string().nullable(),
  trial_dir: z.string().nullable(),
  archive_root: z.string().nullable(),
  snapshot_sha256: z.string().nullable(),
  failure_reason: z.string().nullable(),
  gaps_json: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string()
})

const reviewTokenRowSchema = z.object({
  token: z.string(),
  draft_id: z.string(),
  revision: z.number().int(),
  snapshot_sha256: z.string(),
  expires_at: z.string(),
  consumed_at: z.string().nullable(),
  created_at: z.string()
})

export type PeerComposeDraftRecord = {
  draftId: string
  repoId: string
  revision: number
  body: PeerComposeDraftBody
  taskSha256: string
  createdAt: string
  updatedAt: string
}

export type PeerComposeOperationRecord = {
  operationId: string
  draftId: string
  revision: number
  payloadSha256: string
  state: 'pending' | 'completed' | 'failed'
  launchId: string | null
  planSha256: string | null
  trialDir: string | null
  archiveRoot: string | null
  snapshotSha256: string | null
  failureReason: string | null
  gaps: PeerComposeGap[]
  createdAt: string
  updatedAt: string
}

export type PeerReviewTokenRecord = {
  token: string
  draftId: string
  revision: number
  snapshotSha256: string
  expiresAt: string
  consumedAt: string | null
  createdAt: string
}

function toDraft(row: unknown): PeerComposeDraftRecord {
  const parsed = draftRowSchema.parse(row)
  return {
    draftId: parsed.draft_id,
    repoId: parsed.repo_id,
    revision: parsed.revision,
    body: PeerComposeDraftBodySchema.parse(JSON.parse(parsed.body_json)),
    taskSha256: parsed.task_sha256,
    createdAt: parsed.created_at,
    updatedAt: parsed.updated_at
  }
}

function toOperation(row: unknown): PeerComposeOperationRecord {
  const parsed = operationRowSchema.parse(row)
  return {
    operationId: parsed.operation_id,
    draftId: parsed.draft_id,
    revision: parsed.revision,
    payloadSha256: parsed.payload_sha256,
    state: parsed.state,
    launchId: parsed.launch_id,
    planSha256: parsed.plan_sha256,
    trialDir: parsed.trial_dir,
    archiveRoot: parsed.archive_root,
    snapshotSha256: parsed.snapshot_sha256,
    failureReason: parsed.failure_reason,
    gaps: parsed.gaps_json ? (JSON.parse(parsed.gaps_json) as PeerComposeGap[]) : [],
    createdAt: parsed.created_at,
    updatedAt: parsed.updated_at
  }
}

function toReviewToken(row: unknown): PeerReviewTokenRecord {
  const parsed = reviewTokenRowSchema.parse(row)
  return {
    token: parsed.token,
    draftId: parsed.draft_id,
    revision: parsed.revision,
    snapshotSha256: parsed.snapshot_sha256,
    expiresAt: parsed.expires_at,
    consumedAt: parsed.consumed_at,
    createdAt: parsed.created_at
  }
}

export type PeerComposeDraftWrite = {
  draftId: string | null
  /** `null` only when creating; an update must name the revision it read. */
  expectedRevision: number | null
  repoId: string
  body: PeerComposeDraftBody
  taskSha256: string
}

/**
 * Compare-and-swap save. A create with an existing id is a conflict (not an overwrite), and an
 * update whose `expectedRevision` is stale writes nothing — the caller learns the current revision
 * and can re-read instead of losing another window's edit.
 */
export function savePeerComposeDraft(
  this: OrchestrationDb,
  input: PeerComposeDraftWrite
): { draft: PeerComposeDraftRecord; replaced: boolean } {
  const now = new Date().toISOString()
  if (input.draftId === null) {
    const draftId = generateId('peerdraft')
    const inserted = this.db
      .prepare(
        `INSERT INTO peer_task_drafts (draft_id, repo_id, revision, body_json, task_sha256, created_at, updated_at)
         VALUES (?, ?, 1, ?, ?, ?, ?)
         ON CONFLICT(draft_id) DO NOTHING`
      )
      .run(draftId, input.repoId, JSON.stringify(input.body), input.taskSha256, now, now)
    if (inserted.changes !== 1) {
      throw new Error('peer_compose_draft_id_collision')
    }
    const draft = this.readPeerComposeDraft(draftId)
    if (!draft) {
      throw new Error('peer_compose_draft_missing')
    }
    return { draft, replaced: false }
  }
  if (input.expectedRevision === null) {
    throw new Error('peer_compose_draft_revision_required')
  }
  const updated = this.db
    .prepare(
      `UPDATE peer_task_drafts
          SET repo_id = ?, revision = revision + 1, body_json = ?, task_sha256 = ?, updated_at = ?
        WHERE draft_id = ? AND revision = ?`
    )
    .run(
      input.repoId,
      JSON.stringify(input.body),
      input.taskSha256,
      now,
      input.draftId,
      input.expectedRevision
    )
  if (updated.changes !== 1) {
    // Distinguish "someone else edited" from "this draft never existed"; both write nothing.
    throw new Error(
      this.readPeerComposeDraft(input.draftId)
        ? 'peer_compose_draft_revision_conflict'
        : 'peer_compose_draft_not_found'
    )
  }
  const draft = this.readPeerComposeDraft(input.draftId)
  if (!draft) {
    throw new Error('peer_compose_draft_missing')
  }
  return { draft, replaced: true }
}

export function readPeerComposeDraft(
  this: OrchestrationDb,
  draftId: string
): PeerComposeDraftRecord | null {
  const row = this.db.prepare('SELECT * FROM peer_task_drafts WHERE draft_id = ?').get(draftId)
  return row ? toDraft(row) : null
}

export function listPeerComposeDrafts(this: OrchestrationDb, limit = 50): PeerComposeDraftRecord[] {
  const rows = this.db
    .prepare('SELECT * FROM peer_task_drafts ORDER BY updated_at DESC LIMIT ?')
    .all(Math.max(1, Math.min(limit, 200)))
  return rows.map(toDraft)
}

export type PeerLaunchSnapshotInput = {
  draftId: string
  revision: number
  snapshot: unknown
  snapshotSha256: string
}

/** Append-only: a second snapshot for the same confirmation is a second record, never an edit. */
export function writePeerLaunchSnapshot(
  this: OrchestrationDb,
  input: PeerLaunchSnapshotInput
): { snapshotId: string } {
  const snapshotId = generateId('peersnapshot')
  this.db
    .prepare(
      `INSERT INTO peer_launch_snapshots (snapshot_id, draft_id, revision, snapshot_json, snapshot_sha256, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    .run(
      snapshotId,
      input.draftId,
      input.revision,
      JSON.stringify(input.snapshot),
      input.snapshotSha256,
      new Date().toISOString()
    )
  return { snapshotId }
}

export type PeerComposeOperationInput = {
  operationId: string
  draftId: string
  revision: number
  payloadSha256: string
}

/**
 * What a confirm may do next. `created`/`takenOver` are the only kinds that may proceed; every
 * other kind is an outcome the caller must report instead of starting anything.
 *
 * - `completed` — this revision has a launch; replay it (same or different operation id).
 * - `inFlight` — another attempt holds the revision and has not gone stale; query it later.
 * - `failed` — that attempt failed. `retryable` says whether a *new* operation may be opened:
 *   a failure that recorded no snapshot and no launch is side-effect free (e.g. an expired review
 *   token), so a fresh review may retry it; one that did record effects keeps the revision fenced.
 * - `conflict` — the same operation id was used for a different draft revision or payload.
 */
export type PeerComposeOperationClaim =
  | { kind: 'created'; operation: PeerComposeOperationRecord }
  | { kind: 'takenOver'; operation: PeerComposeOperationRecord }
  | { kind: 'completed'; operation: PeerComposeOperationRecord; sameOperation: boolean }
  | { kind: 'inFlight'; operation: PeerComposeOperationRecord }
  | {
      kind: 'failed'
      operation: PeerComposeOperationRecord
      retryable: boolean
    }
  | { kind: 'conflict'; operation: PeerComposeOperationRecord }

/** How long a `pending` row may sit untouched before a retry may take it over as crashed. */
export const PEER_COMPOSE_OPERATION_LEASE_MS = 120_000

function hasRecordedEffects(operation: PeerComposeOperationRecord): boolean {
  return operation.snapshotSha256 !== null || operation.launchId !== null
}

/**
 * The one place a confirm may acquire the right to act.
 *
 * It runs in one `BEGIN IMMEDIATE` transaction because the decision and the row are the same fact:
 * two windows, a double click, or a crash followed by a retry must all resolve to at most one
 * launch per draft revision, and a read-then-insert would let two of them both see "nothing yet".
 *
 * Recovery rules (issue #168 review):
 * - a `pending` row older than the lease, with no snapshot and no launch, is a crash; a retry takes
 *   it over under the same operation id rather than leaving the revision stuck forever;
 * - a `failed` row that recorded no effects may be followed by a *new* operation (a new review is a
 *   normal user action); the failed row is kept as audit and its identity is never rewritten;
 * - a `failed` row that recorded a snapshot or a launch keeps the revision fenced: retrying would
 *   have to guess whether the trial exists.
 */
export function claimPeerComposeOperation(
  this: OrchestrationDb,
  input: PeerComposeOperationInput & { now?: number; leaseMs?: number }
): PeerComposeOperationClaim {
  const nowMs = input.now ?? Date.now()
  const now = new Date(nowMs).toISOString()
  const leaseMs = input.leaseMs ?? PEER_COMPOSE_OPERATION_LEASE_MS
  this.db.exec('BEGIN IMMEDIATE')
  try {
    const sameId = this.readPeerComposeOperation(input.operationId)
    if (sameId) {
      if (
        sameId.draftId !== input.draftId ||
        sameId.revision !== input.revision ||
        sameId.payloadSha256 !== input.payloadSha256
      ) {
        this.db.exec('COMMIT')
        return { kind: 'conflict', operation: sameId }
      }
      if (sameId.state === 'completed') {
        this.db.exec('COMMIT')
        return { kind: 'completed', operation: sameId, sameOperation: true }
      }
      if (sameId.state === 'failed') {
        this.db.exec('COMMIT')
        return { kind: 'failed', operation: sameId, retryable: !hasRecordedEffects(sameId) }
      }
      const ageMs = nowMs - Date.parse(sameId.updatedAt)
      if (!hasRecordedEffects(sameId) && ageMs >= leaseMs) {
        const claimed = this.db
          .prepare(
            `UPDATE peer_compose_operations SET updated_at = ?
              WHERE operation_id = ? AND state = 'pending' AND updated_at = ?`
          )
          .run(now, input.operationId, sameId.updatedAt)
        if (claimed.changes === 1) {
          const adopted = this.readPeerComposeOperation(input.operationId)
          if (!adopted) {
            throw new Error('peer_compose_operation_missing')
          }
          this.db.exec('COMMIT')
          return { kind: 'takenOver', operation: adopted }
        }
      }
      this.db.exec('COMMIT')
      return { kind: 'inFlight', operation: sameId }
    }

    const revisionRows = this.db
      .prepare(
        `SELECT * FROM peer_compose_operations
          WHERE draft_id = ? AND revision = ?
          ORDER BY created_at ASC, rowid ASC`
      )
      .all(input.draftId, input.revision)
      .map(toOperation)
    const completed = revisionRows.find((row) => row.state === 'completed')
    if (completed) {
      this.db.exec('COMMIT')
      return { kind: 'completed', operation: completed, sameOperation: false }
    }
    const partial = revisionRows.find(
      (row) => row.state === 'failed' && hasRecordedEffects(row)
    )
    if (partial) {
      this.db.exec('COMMIT')
      return { kind: 'failed', operation: partial, retryable: false }
    }
    const inFlight = revisionRows.find((row) => row.state === 'pending')
    if (
      inFlight &&
      nowMs - Date.parse(inFlight.updatedAt) < leaseMs
    ) {
      this.db.exec('COMMIT')
      return { kind: 'inFlight', operation: inFlight }
    }
    if (inFlight) {
      const claimed = this.db
        .prepare(
          `UPDATE peer_compose_operations SET updated_at = ?
            WHERE operation_id = ? AND state = 'pending' AND updated_at = ?`
        )
        .run(now, inFlight.operationId, inFlight.updatedAt)
      if (claimed.changes !== 1) {
        const current = this.readPeerComposeOperation(inFlight.operationId)
        this.db.exec('COMMIT')
        return current
          ? { kind: 'inFlight', operation: current }
          : { kind: 'failed', operation: inFlight, retryable: true }
      }
      this.db.exec('COMMIT')
      return { kind: 'takenOver', operation: inFlight }
    }
    this.db
      .prepare(
        `INSERT INTO peer_compose_operations (
           operation_id, draft_id, revision, payload_sha256, state, created_at, updated_at
         ) VALUES (?, ?, ?, ?, 'pending', ?, ?)`
      )
      .run(input.operationId, input.draftId, input.revision, input.payloadSha256, now, now)
    const created = this.readPeerComposeOperation(input.operationId)
    if (!created) {
      throw new Error('peer_compose_operation_missing')
    }
    this.db.exec('COMMIT')
    return { kind: 'created', operation: created }
  } catch (error) {
    this.db.exec('ROLLBACK')
    throw error
  }
}

export function readPeerComposeOperation(
  this: OrchestrationDb,
  operationId: string
): PeerComposeOperationRecord | null {
  const row = this.db
    .prepare('SELECT * FROM peer_compose_operations WHERE operation_id = ?')
    .get(operationId)
  return row ? toOperation(row) : null
}

export function markPeerComposeOperationCompleted(
  this: OrchestrationDb,
  operationId: string,
  completed: {
    launchId: string
    planSha256: string
    trialDir: string
    archiveRoot: string
    snapshotSha256: string
    result: unknown
  }
): PeerComposeOperationRecord {
  this.db
    .prepare(
      `UPDATE peer_compose_operations
          SET state = 'completed', launch_id = ?, plan_sha256 = ?, trial_dir = ?, archive_root = ?,
              snapshot_sha256 = ?, result_json = ?, updated_at = ?
        WHERE operation_id = ?`
    )
    .run(
      completed.launchId,
      completed.planSha256,
      completed.trialDir,
      completed.archiveRoot,
      completed.snapshotSha256,
      JSON.stringify(completed.result),
      new Date().toISOString(),
      operationId
    )
  const record = this.readPeerComposeOperation(operationId)
  if (!record) {
    throw new Error('peer_compose_operation_missing')
  }
  return record
}

/**
 * A failed attempt stays a failed record: the trial/grant identity in it must not be swapped for a
 * fresh one by retrying. A human may review again, which is a new revision and a new operation.
 */
export function markPeerComposeOperationFailed(
  this: OrchestrationDb,
  operationId: string,
  failure: { reason: string; gaps?: PeerComposeGap[] }
): PeerComposeOperationRecord {
  this.db
    .prepare(
      `UPDATE peer_compose_operations
          SET state = 'failed', failure_reason = ?, gaps_json = ?, updated_at = ?
        WHERE operation_id = ? AND state = 'pending'`
    )
    .run(
      failure.reason.slice(0, 4000),
      failure.gaps && failure.gaps.length > 0 ? JSON.stringify(failure.gaps) : null,
      new Date().toISOString(),
      operationId
    )
  const record = this.readPeerComposeOperation(operationId)
  if (!record) {
    throw new Error('peer_compose_operation_missing')
  }
  return record
}

export function recordPeerReviewToken(
  this: OrchestrationDb,
  input: { token: string; draftId: string; revision: number; snapshotSha256: string; expiresAt: string }
): void {
  this.db
    .prepare(
      `INSERT INTO peer_review_tokens (token, draft_id, revision, snapshot_sha256, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    .run(
      input.token,
      input.draftId,
      input.revision,
      input.snapshotSha256,
      input.expiresAt,
      new Date().toISOString()
    )
}

export function readPeerReviewToken(
  this: OrchestrationDb,
  token: string
): PeerReviewTokenRecord | null {
  const row = this.db.prepare('SELECT * FROM peer_review_tokens WHERE token = ?').get(token)
  return row ? toReviewToken(row) : null
}

/**
 * A token is single-use per confirmation but not a lock: a different `operationId` replaying the
 * same confirmation still resolves through the operation's `(draft, revision)` index. Returns false
 * when another confirmation already consumed it.
 */
export function consumePeerReviewToken(this: OrchestrationDb, token: string): boolean {
  const consumed = this.db
    .prepare(
      `UPDATE peer_review_tokens SET consumed_at = ? WHERE token = ? AND consumed_at IS NULL`
    )
    .run(new Date().toISOString(), token)
  return consumed.changes === 1
}

export type PeerComposeStoreMethods = {
  savePeerComposeDraft: typeof savePeerComposeDraft
  readPeerComposeDraft: typeof readPeerComposeDraft
  listPeerComposeDrafts: typeof listPeerComposeDrafts
  writePeerLaunchSnapshot: typeof writePeerLaunchSnapshot
  claimPeerComposeOperation: typeof claimPeerComposeOperation
  readPeerComposeOperation: typeof readPeerComposeOperation
  markPeerComposeOperationCompleted: typeof markPeerComposeOperationCompleted
  markPeerComposeOperationFailed: typeof markPeerComposeOperationFailed
  recordPeerReviewToken: typeof recordPeerReviewToken
  readPeerReviewToken: typeof readPeerReviewToken
  consumePeerReviewToken: typeof consumePeerReviewToken
}

export function attachPeerComposeStore(ctor: { prototype: object }): void {
  Object.assign(ctor.prototype, {
    savePeerComposeDraft,
    readPeerComposeDraft,
    listPeerComposeDrafts,
    writePeerLaunchSnapshot,
    claimPeerComposeOperation,
    readPeerComposeOperation,
    markPeerComposeOperationCompleted,
    markPeerComposeOperationFailed,
    recordPeerReviewToken,
    readPeerReviewToken,
    consumePeerReviewToken
  })
}
