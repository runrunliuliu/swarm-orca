// Test fixture for the Board store (issue #137 / D2). Not production code: it writes the
// `orchestration_board_configs` / `orchestration_boards` rows that T1's `writeRunBoardConfig` owns in
// production, because the store deliberately never creates a Board itself.
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { hashCanonical } from '../../../rpc/orchestration-mutation-receipt'
import { OrchestrationError } from '../../orchestration-error'
import { OrchestrationDb } from '../orchestration-db'
import type { BoardLimits, BoardRow } from './board-types'

/** The §4.1 frozen quota values; a test that needs a tighter bound passes an override. */
export const FROZEN_BOARD_LIMITS: BoardLimits = {
  titleMaxBytes: 200,
  bodyMaxBytes: 32_768,
  maxTags: 8,
  tagMaxBytes: 32,
  maxPosts: 4_096,
  maxBodyBytesTotal: 134_217_728,
  maxAccessRows: 100_000,
  maxAccessBytes: 67_108_864,
  maxAccessRowBytes: 16_384,
  maxPostsPerWorkerPerWindow: 10,
  maxAccessesPerWorkerPerWindow: 120,
  rateWindowSeconds: 60,
  listDefaultLimit: 50,
  listMaxLimit: 200
}

const BOARDS_INSERT_SQL = `INSERT INTO orchestration_boards (
  run_id, created_at, closed_at, revision, next_post_seq, next_access_seq,
  post_count, body_bytes_total, access_count, access_bytes_total,
  title_max_bytes, body_max_bytes, max_tags, tag_max_bytes,
  max_posts, max_body_bytes_total, max_access_rows, max_access_bytes, max_access_row_bytes,
  max_posts_per_worker_per_window, max_accesses_per_worker_per_window, rate_window_seconds,
  list_default_limit, list_max_limit
) VALUES (?, datetime('now'), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`

export type BoardTestRun = {
  runId: string
  coordinatorHandle: string
  coordinatorPaneKey: string
}

export type BoardTestDatabase = {
  db: OrchestrationDb
  path: string
  dir: string
}

/** An in-memory database: the default for store/quota/replay/member tests. */
export function openMemoryBoardDatabase(): OrchestrationDb {
  return new OrchestrationDb(':memory:')
}

/** A real database file under the caller's TMPDIR (the run command points it inside the worktree). */
export function openFileBoardDatabase(
  options: { path?: string; dir?: string } = {}
): BoardTestDatabase {
  const dir = options.dir ?? mkdtempSync(join(tmpdir(), 'orca-board-'))
  const path = options.path ?? join(dir, 'orchestration.db')
  return { db: new OrchestrationDb(path), path, dir }
}

/**
 * A Run with an enabled Board: `runs` row, immutable `board_configs` row, mutable `boards` row.
 *
 * `limits` tightens individual bounds for a quota test; everything else stays at the frozen value.
 */
export function createBoardTestRun(
  db: OrchestrationDb,
  options: { objective?: string; limits?: Partial<BoardLimits> } = {}
): BoardTestRun {
  const limits: BoardLimits = { ...FROZEN_BOARD_LIMITS, ...options.limits }
  const run = db.createRun({
    objective: options.objective ?? 'board store fixture',
    coordinatorHandle: 'term_coordinator',
    coordinatorPaneKey: 'tab_coordinator:leaf_coordinator'
  })
  const receipt = JSON.stringify({
    schemaVersion: 1,
    boardEnabled: true,
    membershipPolicy: 'fixed_roster_v1',
    quotas: limits
  })
  db.db
    .prepare(
      `INSERT INTO orchestration_board_configs (run_id, config_hash, receipt, created_at)
       VALUES (?, ?, ?, datetime('now'))`
    )
    .run(run.id, hashCanonical(JSON.parse(receipt) as unknown), receipt)
  insertBoardRow(db, run.id, limits)
  return {
    runId: run.id,
    coordinatorHandle: 'term_coordinator',
    coordinatorPaneKey: 'tab_coordinator:leaf_coordinator'
  }
}

/** A Run with no Board at all: the `board_disabled` case. */
export function createBoardlessTestRun(db: OrchestrationDb): string {
  return db.createRun({
    objective: 'ordinary run without a board',
    coordinatorHandle: 'term_plain',
    coordinatorPaneKey: 'tab_plain:leaf_plain'
  }).id
}

/** Writes (or rewrites) the mutable boards row; `overrides` may set counters or limits directly. */
export function insertBoardRow(
  db: OrchestrationDb,
  runId: string,
  overrides: Partial<BoardLimits> & Partial<BoardRow> = {}
): BoardRow {
  const limits: BoardLimits = { ...FROZEN_BOARD_LIMITS, ...pickLimits(overrides) }
  db.db
    .prepare(BOARDS_INSERT_SQL)
    .run(
      runId,
      (overrides.closed_at as string | null | undefined) ?? null,
      overrides.revision ?? 0,
      overrides.next_post_seq ?? 0,
      overrides.next_access_seq ?? 0,
      overrides.post_count ?? 0,
      overrides.body_bytes_total ?? 0,
      overrides.access_count ?? 0,
      overrides.access_bytes_total ?? 0,
      limits.titleMaxBytes,
      limits.bodyMaxBytes,
      limits.maxTags,
      limits.tagMaxBytes,
      limits.maxPosts,
      limits.maxBodyBytesTotal,
      limits.maxAccessRows,
      limits.maxAccessBytes,
      limits.maxAccessRowBytes,
      limits.maxPostsPerWorkerPerWindow,
      limits.maxAccessesPerWorkerPerWindow,
      limits.rateWindowSeconds,
      limits.listDefaultLimit,
      limits.listMaxLimit
    )
  return readBoardRow(db, runId)
}

export function readBoardRow(db: OrchestrationDb, runId: string): BoardRow {
  return db.db.prepare('SELECT * FROM orchestration_boards WHERE run_id = ?').get(runId) as BoardRow
}

/**
 * A synthetic `dispatch_contexts` row with the live-identity field set the member predicate compares.
 *
 * Direct SQL on purpose: creating a Dispatch through `createDispatchContext` runs the spawn/start-grant
 * admission, which is not what a membership test is about.
 */
export function insertBoardDispatch(
  db: OrchestrationDb,
  params: {
    runId: string
    handle: string
    paneKey: string
    launchTokenHash: string
    processIncarnation: string
    hostScope?: Record<string, unknown>
    status?: 'pending' | 'dispatched' | 'completed'
  }
): string {
  const task = db.createTask({ runId: params.runId, spec: `board fixture for ${params.handle}` })
  const dispatchId = `ctx_${params.handle.replace(/[^a-z0-9]/gi, '')}_${params.paneKey.replace(/[^a-z0-9]/gi, '')}`
  db.db
    .prepare(
      `INSERT INTO dispatch_contexts (
         id, run_id, task_id, assignee_handle, assignee_pane_key, launch_token_hash,
         process_incarnation, host_scope, status, depth
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`
    )
    .run(
      dispatchId,
      params.runId,
      task.id,
      params.handle,
      params.paneKey,
      params.launchTokenHash,
      params.processIncarnation,
      JSON.stringify(params.hostScope ?? { kind: 'local', hostId: 'local' }),
      params.status ?? 'dispatched'
    )
  return dispatchId
}

/**
 * Pins a strict Coordinator for the Run, so the member predicate sees a controller pane that must
 * never be treated as a member.
 */
export function insertStrictCoordinator(
  db: OrchestrationDb,
  runId: string,
  authority: {
    terminalHandle: string
    paneKey: string
    processIncarnation: string
    launchTokenHash: string
    hostScope: Record<string, unknown>
  }
): void {
  db.db
    .prepare('INSERT INTO strict_run_coordinators (run_id, authority) VALUES (?, ?)')
    .run(runId, JSON.stringify(authority))
}

/** Runs a call that must refuse, and returns the refusal (code + data) for assertions. */
export function refusalOf(fn: () => unknown): OrchestrationError {
  try {
    fn()
  } catch (error) {
    if (error instanceof OrchestrationError) {
      return error
    }
    throw error
  }
  throw new Error('expected a Board refusal, but the call returned normally')
}

/** Raw row counts, used to prove that a refusal wrote nothing. */
export function boardRowCounts(
  db: OrchestrationDb,
  runId: string
): { posts: number; accesses: number; revocations: number } {
  const count = (table: string): number =>
    (
      db.db.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE run_id = ?`).get(runId) as {
        count: number
      }
    ).count
  return {
    posts: count('orchestration_board_posts'),
    accesses: count('orchestration_board_accesses'),
    revocations: count('orchestration_board_member_revocations')
  }
}

function pickLimits(overrides: Partial<BoardLimits> & Partial<BoardRow>): Partial<BoardLimits> {
  const limits: Partial<BoardLimits> = {}
  const keys = Object.keys(FROZEN_BOARD_LIMITS) as (keyof BoardLimits)[]
  for (const key of keys) {
    const value = overrides[key]
    if (typeof value === 'number') {
      limits[key] = value
    }
  }
  return limits
}
