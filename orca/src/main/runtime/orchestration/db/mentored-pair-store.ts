import { z } from 'zod'
import type { OrchestrationDb } from './orchestration-db'
import type { TuiAgent } from '../../../../shared/tui-agent'

const terminalSchema = z.object({
  handle: z.string().min(1),
  ptyId: z.string().min(1),
  incarnationId: z.string().min(1).nullable(),
  executionHostId: z.string().min(1).nullable()
})

const rowSchema = z.object({
  worktree_id: z.string(),
  run_id: z.string(),
  worker_handle: z.string(),
  worker_pty_id: z.string(),
  worker_incarnation_id: z.string().nullable(),
  worker_execution_host_id: z.string().nullable(),
  mentor_handle: z.string(),
  mentor_pty_id: z.string(),
  mentor_incarnation_id: z.string().nullable(),
  mentor_execution_host_id: z.string().nullable(),
  worker_agent: z.string(),
  mentor_agent: z.string(),
  mentor_model: z.string().nullable(),
  layout: z.enum(['split', 'tabs']),
  status: z.enum(['active', 'released']),
  source: z.enum(['ui', 'auto_evolve']),
  released_at: z.number().int().nullable(),
  last_turn_count: z.number().int().nullable(),
  bar_dismissed: z.number().int(),
  created_at: z.number().int(),
  updated_at: z.number().int()
})

export type MentoredPairTerminal = z.infer<typeof terminalSchema>

export type MentoredPairRecord = {
  worktreeId: string
  runId: string
  worker: MentoredPairTerminal
  mentor: MentoredPairTerminal
  workerAgent: TuiAgent
  mentorAgent: TuiAgent
  mentorModel: string | null
  layout: 'split' | 'tabs'
  status: 'active' | 'released'
  source: 'ui' | 'auto_evolve'
  releasedAt: number | null
  lastTurnCount: number | null
  barDismissed: boolean
  createdAt: number
  updatedAt: number
}

export type MentoredPairInput = Omit<MentoredPairRecord, 'createdAt' | 'updatedAt'> & {
  createdAt?: number
}

export type MentoredPairPatch = Partial<
  Pick<MentoredPairRecord, 'status' | 'releasedAt' | 'lastTurnCount' | 'barDismissed'>
>

function toRecord(row: unknown): MentoredPairRecord {
  const parsed = rowSchema.parse(row)
  return {
    worktreeId: parsed.worktree_id,
    runId: parsed.run_id,
    worker: {
      handle: parsed.worker_handle,
      ptyId: parsed.worker_pty_id,
      incarnationId: parsed.worker_incarnation_id,
      executionHostId: parsed.worker_execution_host_id
    },
    mentor: {
      handle: parsed.mentor_handle,
      ptyId: parsed.mentor_pty_id,
      incarnationId: parsed.mentor_incarnation_id,
      executionHostId: parsed.mentor_execution_host_id
    },
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: agents are opaque strings on the wire; every writer passes a TuiAgent.
    workerAgent: parsed.worker_agent as TuiAgent,
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: same as workerAgent.
    mentorAgent: parsed.mentor_agent as TuiAgent,
    mentorModel: parsed.mentor_model,
    layout: parsed.layout,
    status: parsed.status,
    source: parsed.source,
    releasedAt: parsed.released_at,
    lastTurnCount: parsed.last_turn_count,
    barDismissed: parsed.bar_dismissed === 1,
    createdAt: parsed.created_at,
    updatedAt: parsed.updated_at
  }
}

const PAIR_COLUMNS = `worktree_id, run_id,
  worker_handle, worker_pty_id, worker_incarnation_id, worker_execution_host_id,
  mentor_handle, mentor_pty_id, mentor_incarnation_id, mentor_execution_host_id,
  worker_agent, mentor_agent, mentor_model, layout, status, source,
  released_at, last_turn_count, bar_dismissed, created_at, updated_at`

function pairValues(pair: MentoredPairInput, now: number) {
  return [
    pair.worktreeId,
    pair.runId,
    pair.worker.handle,
    pair.worker.ptyId,
    pair.worker.incarnationId,
    pair.worker.executionHostId,
    pair.mentor.handle,
    pair.mentor.ptyId,
    pair.mentor.incarnationId,
    pair.mentor.executionHostId,
    pair.workerAgent,
    pair.mentorAgent,
    pair.mentorModel,
    pair.layout,
    pair.status,
    pair.source,
    pair.releasedAt,
    pair.lastTurnCount,
    pair.barDismissed ? 1 : 0,
    pair.createdAt ?? now,
    now
  ]
}

/**
 * Write the whole pair record, replacing any row for the worktree.
 *
 * `onlyIfAbsent` is the one-time localStorage migration path: an existing runtime row always
 * wins over a stale client copy, so the migration can never downgrade `released` back to
 * `active` or overwrite a newer `run_id`.
 */
export function upsertMentoredPair(
  this: OrchestrationDb,
  input: MentoredPairInput,
  opts: { onlyIfAbsent?: boolean } = {}
): MentoredPairRecord {
  const now = Date.now()
  const values = pairValues(input, now)
  if (opts.onlyIfAbsent) {
    this.db
      .prepare(
        `INSERT INTO mentored_pairs (${PAIR_COLUMNS})
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(worktree_id) DO NOTHING`
      )
      .run(...values)
  } else {
    this.db
      .prepare(
        `INSERT INTO mentored_pairs (${PAIR_COLUMNS})
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(worktree_id) DO UPDATE SET
           run_id = excluded.run_id,
           worker_handle = excluded.worker_handle,
           worker_pty_id = excluded.worker_pty_id,
           worker_incarnation_id = excluded.worker_incarnation_id,
           worker_execution_host_id = excluded.worker_execution_host_id,
           mentor_handle = excluded.mentor_handle,
           mentor_pty_id = excluded.mentor_pty_id,
           mentor_incarnation_id = excluded.mentor_incarnation_id,
           mentor_execution_host_id = excluded.mentor_execution_host_id,
           worker_agent = excluded.worker_agent,
           mentor_agent = excluded.mentor_agent,
           mentor_model = excluded.mentor_model,
           layout = excluded.layout,
           status = excluded.status,
           source = excluded.source,
           released_at = excluded.released_at,
           last_turn_count = excluded.last_turn_count,
           bar_dismissed = excluded.bar_dismissed,
           updated_at = excluded.updated_at`
      )
      .run(...values)
  }
  const record = this.readMentoredPair(input.worktreeId)
  if (!record) {
    throw new Error('mentored_pair_record_missing')
  }
  return record
}

export function readMentoredPair(
  this: OrchestrationDb,
  worktreeId: string
): MentoredPairRecord | null {
  const row = this.db.prepare('SELECT * FROM mentored_pairs WHERE worktree_id = ?').get(worktreeId)
  return row ? toRecord(row) : null
}

export function listMentoredPairs(
  this: OrchestrationDb,
  worktreeId?: string
): MentoredPairRecord[] {
  const rows = worktreeId
    ? this.db
        .prepare('SELECT * FROM mentored_pairs WHERE worktree_id = ? ORDER BY updated_at DESC')
        .all(worktreeId)
    : this.db.prepare('SELECT * FROM mentored_pairs ORDER BY updated_at DESC').all()
  return rows.map(toRecord)
}

/**
 * Partial update of the mutable lifecycle fields. The caller has already verified the row's
 * `run_id` matches — a stale writer (an old recycle racing a re-enable) must not be able to
 * flip a newer pair back to `released`.
 */
export function patchMentoredPair(
  this: OrchestrationDb,
  worktreeId: string,
  patch: MentoredPairPatch
): MentoredPairRecord {
  const current = this.readMentoredPair(worktreeId)
  if (!current) {
    throw new Error('mentored_pair_record_missing')
  }
  const next = { ...current, ...patch }
  this.db
    .prepare(
      `UPDATE mentored_pairs SET
         status = ?, released_at = ?, last_turn_count = ?, bar_dismissed = ?, updated_at = ?
       WHERE worktree_id = ?`
    )
    .run(
      next.status,
      next.releasedAt,
      next.lastTurnCount,
      next.barDismissed ? 1 : 0,
      Date.now(),
      worktreeId
    )
  const record = this.readMentoredPair(worktreeId)
  if (!record) {
    throw new Error('mentored_pair_record_missing')
  }
  return record
}

export function deleteMentoredPair(this: OrchestrationDb, worktreeId: string): boolean {
  const result = this.db.prepare('DELETE FROM mentored_pairs WHERE worktree_id = ?').run(worktreeId)
  return result.changes === 1
}

export type MentoredPairStoreMethods = {
  upsertMentoredPair: typeof upsertMentoredPair
  readMentoredPair: typeof readMentoredPair
  listMentoredPairs: typeof listMentoredPairs
  patchMentoredPair: typeof patchMentoredPair
  deleteMentoredPair: typeof deleteMentoredPair
}

export function attachMentoredPairStore(ctor: { prototype: object }): void {
  Object.assign(ctor.prototype, {
    upsertMentoredPair,
    readMentoredPair,
    listMentoredPairs,
    patchMentoredPair,
    deleteMentoredPair
  })
}
