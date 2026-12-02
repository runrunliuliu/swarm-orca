// Test fixture for the Board store (issue #137 / D2). Not production code: it writes the
// `orchestration_board_configs` / `orchestration_boards` rows that T1's `writeRunBoardConfig` owns in
// production, because the store deliberately never creates a Board itself.
//
// The frozen numbers come from `BOARD_CONFIG_QUOTAS` (P3-9), never a second copy: admission verifies the
// receipt against the Board row on every call (P1-1), so a fixture that invented its own numbers would be
// a damaged record, not a differently-configured Board. A test that needs to reach a bound early seeds the
// *counters* (the mutable half) instead of shrinking a quota.
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BOARD_CONFIG_QUOTAS } from '../../board-config'
import { hashCanonical } from '../../../rpc/orchestration-mutation-receipt'
import { OrchestrationError } from '../../orchestration-error'
import { OrchestrationDb } from '../orchestration-db'
import type { BoardLimits, BoardRow } from './board-types'

/** The §4.1 frozen quota values, from the one constant the server validates the record with. */
export const FROZEN_BOARD_LIMITS: BoardLimits = { ...BOARD_CONFIG_QUOTAS }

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
 * `counters` seeds the Board row's mutable half at creation (a counter is what a quota test may move);
 * `boardEnabled: false` writes the Board-off Peer shape T1's writer produces.
 */
export function createBoardTestRun(
  db: OrchestrationDb,
  options: {
    objective?: string
    counters?: Partial<BoardRow>
    boardEnabled?: boolean
    handle?: string
    paneKey?: string
  } = {}
): BoardTestRun {
  const boardEnabled = options.boardEnabled ?? true
  const run = db.createRun({
    objective: options.objective ?? 'board store fixture',
    coordinatorHandle: options.handle ?? 'term_coordinator',
    coordinatorPaneKey: options.paneKey ?? 'tab_coordinator:leaf_coordinator'
  })
  writeBoardConfigRow(db, run.id, boardEnabled)
  insertBoardRow(db, run.id, options.counters ?? {})
  return {
    runId: run.id,
    coordinatorHandle: options.handle ?? 'term_coordinator',
    coordinatorPaneKey: options.paneKey ?? 'tab_coordinator:leaf_coordinator'
  }
}

/** A configured but Board-off Peer Run: both rows exist, the receipt says `boardEnabled: false`. */
export function createBoardOffTestRun(db: OrchestrationDb, objective = 'board off run'): string {
  return createBoardTestRun(db, { objective, boardEnabled: false }).runId
}

/** A Run with no Board configuration at all: the `board_disabled` case. */
export function createBoardlessTestRun(db: OrchestrationDb): string {
  return db.createRun({
    objective: 'ordinary run without a board',
    coordinatorHandle: 'term_plain',
    coordinatorPaneKey: 'tab_plain:leaf_plain'
  }).id
}

/**
 * The immutable receipt T1's `writeRunBoardConfig` writes, or a deliberately damaged one.
 *
 * `quotas` is overridable only for the P1-1 cases: the store verifies the receipt against the Board row,
 * so a damaged fixture is how a record no writer could produce is simulated.
 */
export function writeBoardConfigRow(
  db: OrchestrationDb,
  runId: string,
  boardEnabled: boolean,
  quotas: Partial<BoardLimits> = {}
): string {
  const receipt = JSON.stringify({
    schemaVersion: 1,
    boardEnabled,
    membershipPolicy: 'fixed_roster_v1',
    quotas: { ...FROZEN_BOARD_LIMITS, ...quotas }
  })
  db.db
    .prepare(
      `INSERT INTO orchestration_board_configs (run_id, config_hash, receipt, created_at)
       VALUES (?, ?, ?, datetime('now'))`
    )
    .run(runId, hashCanonical(JSON.parse(receipt) as unknown), receipt)
  return receipt
}

/** Writes the mutable Board row; `overrides` may seed counters, sequences, `closed_at`. */
export function insertBoardRow(
  db: OrchestrationDb,
  runId: string,
  overrides: Partial<BoardRow> = {}
): BoardRow {
  db.db
    .prepare(BOARDS_INSERT_SQL)
    .run(
      runId,
      overrides.closed_at ?? null,
      overrides.revision ?? 0,
      overrides.next_post_seq ?? 0,
      overrides.next_access_seq ?? 0,
      overrides.post_count ?? 0,
      overrides.body_bytes_total ?? 0,
      overrides.access_count ?? 0,
      overrides.access_bytes_total ?? 0,
      overrides.title_max_bytes ?? FROZEN_BOARD_LIMITS.titleMaxBytes,
      overrides.body_max_bytes ?? FROZEN_BOARD_LIMITS.bodyMaxBytes,
      overrides.max_tags ?? FROZEN_BOARD_LIMITS.maxTags,
      overrides.tag_max_bytes ?? FROZEN_BOARD_LIMITS.tagMaxBytes,
      overrides.max_posts ?? FROZEN_BOARD_LIMITS.maxPosts,
      overrides.max_body_bytes_total ?? FROZEN_BOARD_LIMITS.maxBodyBytesTotal,
      overrides.max_access_rows ?? FROZEN_BOARD_LIMITS.maxAccessRows,
      overrides.max_access_bytes ?? FROZEN_BOARD_LIMITS.maxAccessBytes,
      overrides.max_access_row_bytes ?? FROZEN_BOARD_LIMITS.maxAccessRowBytes,
      overrides.max_posts_per_worker_per_window ?? FROZEN_BOARD_LIMITS.maxPostsPerWorkerPerWindow,
      overrides.max_accesses_per_worker_per_window ??
        FROZEN_BOARD_LIMITS.maxAccessesPerWorkerPerWindow,
      overrides.rate_window_seconds ?? FROZEN_BOARD_LIMITS.rateWindowSeconds,
      overrides.list_default_limit ?? FROZEN_BOARD_LIMITS.listDefaultLimit,
      overrides.list_max_limit ?? FROZEN_BOARD_LIMITS.listMaxLimit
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
 * admission, which is not what a membership test is about. `dispatchId` lets a test keep its own id, so
 * the store's §3.2 Dispatch-in-Run check (P2-2) sees a real row under the id the test appends with.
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
    dispatchId?: string
  }
): string {
  const task = db.createTask({ runId: params.runId, spec: `board fixture for ${params.handle}` })
  const dispatchId =
    params.dispatchId ??
    `ctx_${params.handle.replace(/[^a-z0-9]/gi, '')}_${params.paneKey.replace(/[^a-z0-9]/gi, '')}`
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
 * A Dispatch row for an id a test already uses as an author/reader, with a stable synthetic identity.
 *
 * `insertBoardDispatch` mints its id from the handle; most store tests do not care about the identity and
 * only need "this dispatch exists in this Run".
 */
export function addBoardDispatch(
  db: OrchestrationDb,
  runId: string,
  dispatchId: string,
  options: { handle?: string; status?: 'pending' | 'dispatched' | 'completed' } = {}
): string {
  const handle = options.handle ?? `term_${dispatchId}`
  const task = db.createTask({ runId, spec: `board fixture for ${dispatchId}` })
  db.db
    .prepare(
      `INSERT INTO dispatch_contexts (
         id, run_id, task_id, assignee_handle, assignee_pane_key, launch_token_hash,
         process_incarnation, host_scope, status, depth
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`
    )
    .run(
      dispatchId,
      runId,
      task.id,
      handle,
      `tab_${dispatchId}:${dispatchId}`,
      `token_${dispatchId}`,
      `incarnation_${dispatchId}`,
      JSON.stringify({ kind: 'local', hostId: 'local' }),
      options.status ?? 'dispatched'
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
