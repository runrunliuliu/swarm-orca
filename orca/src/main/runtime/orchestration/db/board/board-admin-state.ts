// Admin state and the `board_disabled` gate.
//
// The v45 schema splits a Board across two rows: the immutable configuration receipt
// (`orchestration_board_configs`, written once by T1's `writeRunBoardConfig`) and the mutable counter
// row (`orchestration_boards`). Admission needs both, and this module is the single place that decides
// "this Run has an enabled Board" for every write and every member read.
import { boardRefusal } from './board-types'
import type {
  BoardAdminState,
  BoardDatabase,
  BoardLimits,
  BoardMemberRevocationRow,
  BoardRow
} from './board-types'
import { BOARD_COLUMN_LIST, REVOCATION_COLUMN_LIST } from './board-rows'

/** The Run's Board row, or `undefined` when this Run has no Board row at all. */
export function readBoardAdminState(db: BoardDatabase, runId: string): BoardAdminState | undefined {
  const row = db.db
    .prepare(`SELECT ${BOARD_COLUMN_LIST} FROM orchestration_boards WHERE run_id = ?`)
    .get(runId) as BoardRow | undefined
  return row ? { board: row, limits: boardLimitsOf(row) } : undefined
}

/**
 * The admission gate for every write and every member read: `board_disabled` unless the Run has an
 * enabled Board.
 *
 * Enabled means *both* rows agree: the configuration receipt says `boardEnabled: true` and the mutable
 * Board row exists. A Run with no configuration (an ordinary or strict Run), a Board-off Peer Run, a
 * receipt that cannot be read, and a configuration whose Board row is missing are all `board_disabled`
 * — admission must never proceed on a record it could not read. The invalid-record refusal for a
 * damaged configuration belongs to T1's `readRunBoardConfig`, which is the module that reports it.
 *
 * The quotas themselves are read from the Board row, because that is the row the counters live in and
 * the row this store keeps consistent (§3.2: counters and inserts share a transaction).
 */
export function assertBoardEnabled(db: BoardDatabase, runId: string): BoardAdminState {
  if (!boardConfigEnabled(db, runId)) {
    throw boardDisabled(runId)
  }
  const state = readBoardAdminState(db, runId)
  if (!state) {
    throw boardDisabled(runId)
  }
  return state
}

/** The §5.2 fence row for one member, or `undefined` when that member was never revoked. */
export function readBoardMemberRevocation(
  db: BoardDatabase,
  runId: string,
  dispatchId: string
): BoardMemberRevocationRow | undefined {
  return db.db
    .prepare(
      `SELECT ${REVOCATION_COLUMN_LIST} FROM orchestration_board_member_revocations
       WHERE run_id = ? AND dispatch_id = ?`
    )
    .get(runId, dispatchId) as BoardMemberRevocationRow | undefined
}

/** The immutable bounds as camelCase, for admission and for refusal payloads. */
export function boardLimitsOf(row: BoardRow): BoardLimits {
  return {
    titleMaxBytes: row.title_max_bytes,
    bodyMaxBytes: row.body_max_bytes,
    maxTags: row.max_tags,
    tagMaxBytes: row.tag_max_bytes,
    maxPosts: row.max_posts,
    maxBodyBytesTotal: row.max_body_bytes_total,
    maxAccessRows: row.max_access_rows,
    maxAccessBytes: row.max_access_bytes,
    maxAccessRowBytes: row.max_access_row_bytes,
    maxPostsPerWorkerPerWindow: row.max_posts_per_worker_per_window,
    maxAccessesPerWorkerPerWindow: row.max_accesses_per_worker_per_window,
    rateWindowSeconds: row.rate_window_seconds,
    listDefaultLimit: row.list_default_limit,
    listMaxLimit: row.list_max_limit
  }
}

function boardConfigEnabled(db: BoardDatabase, runId: string): boolean {
  const row = db.db
    .prepare('SELECT receipt FROM orchestration_board_configs WHERE run_id = ?')
    .get(runId) as { receipt: string } | undefined
  if (!row) {
    return false
  }
  try {
    const parsed: unknown = JSON.parse(row.receipt)
    return (
      typeof parsed === 'object' &&
      parsed !== null &&
      (parsed as { boardEnabled?: unknown }).boardEnabled === true
    )
  } catch {
    return false
  }
}

function boardDisabled(runId: string): Error {
  return boardRefusal(
    'board_disabled',
    `Run ${runId} has no enabled Board. A Run without an enabled Board shares nothing.`,
    { runId }
  )
}
