// Admin state and the `board_disabled` gate.
//
// The v45 schema splits a Board across two rows: the immutable configuration receipt
// (`orchestration_board_configs`, written once by `writeRunBoardConfig`) and the mutable counter row
// (`orchestration_boards`). Admission needs both, and this module is the single place that decides
// "this Run has an enabled Board" for every write and every member read.
import { OrchestrationError } from '../../orchestration-error'
import { readRunBoardConfig } from './run-board-config'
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
 * The admission gate for every write and every member read.
 *
 * The enforced numbers are the verified record, not a row someone could have edited (review P1-1):
 * `readRunBoardConfig` re-parses the receipt, re-checks `config_hash` and compares the fourteen
 * materialised quota columns against it, and the schema's `trg_orchestration_boards_immutable` refuses
 * an UPDATE of either half. So this function has exactly three outcomes, and they do not overlap:
 *
 *   * no configuration row — `board_disabled` (an ordinary or strict Run);
 *   * a configuration whose receipt says `boardEnabled: false` — `board_disabled` (a Board-off Peer Run);
 *   * a damaged record — a receipt that does not parse or re-hash, a configuration with no Board row, or
 *     a quota column that disagrees with the receipt — `start_grant_board_config_invalid` (§4.2/§4.3's
 *     record-level refusal, never a downgrade and never an admission).
 *
 * Once a configuration is verified enabled, the counters and limits below come from the same Board row
 * the checks just reconciled, so nothing downstream re-reads an unverified number.
 */
export function assertBoardEnabled(db: BoardDatabase, runId: string): BoardAdminState {
  const config = readRunBoardConfig(db, runId)
  if (!config) {
    throw boardDisabled(runId)
  }
  if (!config.config.boardEnabled) {
    throw boardDisabled(runId)
  }
  const state = readBoardAdminState(db, runId)
  if (!state) {
    // Unreachable through `readRunBoardConfig` (it already refuses a configuration without its Board
    // row); kept so a future reader change cannot turn this into a silent Board-off.
    throw new OrchestrationError(
      'start_grant_board_config_invalid',
      `Run ${runId} has an enabled Board configuration but no Board row; the record is unreadable, not Board-off.`,
      { runId }
    )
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

function boardDisabled(runId: string): Error {
  return boardRefusal(
    'board_disabled',
    `Run ${runId} has no enabled Board. A Run without an enabled Board shares nothing.`,
    { runId }
  )
}
