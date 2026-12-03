import { z } from 'zod'
import type { OrchestrationDb } from '../orchestration-db'
import { OrchestrationError } from '../../orchestration-error'
import {
  boardConfigHashOf,
  boardConfigSchema,
  type BoardConfig,
  type BoardConfigQuotas
} from '../../board-config'

/**
 * The Board configuration a Run was created with: immutable for the life of the Run.
 *
 * Two rows are written together (the frozen receipt and the mutable-counter Board row) because the
 * schema splits them that way: the receipt is the record, the Board row is what quota accounting reads
 * on the hot path. This module is the only writer of either.
 */
export type RunBoardConfig = {
  runId: string
  config: BoardConfig
  configHash: string
  createdAt: string
}

type BoardDb = Pick<OrchestrationDb, 'db'>

const INSERT_CONFIG_SQL = `INSERT INTO orchestration_board_configs (
  run_id, config_hash, receipt, created_at
) VALUES (?, ?, ?, ?)`

// One column list, used by the insert and by the read-back comparison, so "what was materialised"
// and "what is verified" cannot drift apart.
const QUOTA_COLUMN_NAMES = [
  'title_max_bytes',
  'body_max_bytes',
  'max_tags',
  'tag_max_bytes',
  'max_posts',
  'max_body_bytes_total',
  'max_access_rows',
  'max_access_bytes',
  'max_access_row_bytes',
  'max_posts_per_worker_per_window',
  'max_accesses_per_worker_per_window',
  'rate_window_seconds',
  'list_default_limit',
  'list_max_limit'
] as const

// The counters and `closed_at` start at their zero/absent state here and are moved only by the Board
// store; the fourteen quota columns are materialised once, from the configuration.
const INSERT_BOARD_SQL = `INSERT INTO orchestration_boards (
  run_id, created_at, closed_at, revision, next_post_seq, next_access_seq, post_count,
  body_bytes_total, access_count, access_bytes_total,
  ${QUOTA_COLUMN_NAMES.join(', ')}
) VALUES (?, ?, NULL, 0, 0, 0, 0, 0, 0, 0, ${QUOTA_COLUMN_NAMES.map(() => '?').join(', ')})`

const SELECT_BOARD_QUOTAS_SQL = `SELECT ${QUOTA_COLUMN_NAMES.join(', ')} FROM orchestration_boards WHERE run_id = ?`

const configRowSchema = z.object({
  config_hash: z.string(),
  receipt: z.string(),
  created_at: z.string()
})

/** Column order of `orchestration_boards`' quota half; one place, so the two cannot drift. */
function quotaColumns(quotas: BoardConfigQuotas): number[] {
  return [
    quotas.titleMaxBytes,
    quotas.bodyMaxBytes,
    quotas.maxTags,
    quotas.tagMaxBytes,
    quotas.maxPosts,
    quotas.maxBodyBytesTotal,
    quotas.maxAccessRows,
    quotas.maxAccessBytes,
    quotas.maxAccessRowBytes,
    quotas.maxPostsPerWorkerPerWindow,
    quotas.maxAccessesPerWorkerPerWindow,
    quotas.rateWindowSeconds,
    quotas.listDefaultLimit,
    quotas.listMaxLimit
  ]
}

function invalidRunBoardConfigRecord(runId: string, reason: string): never {
  throw new OrchestrationError(
    'start_grant_board_config_invalid',
    `Run ${runId} has an unreadable Board configuration (${reason}); it cannot be read as "Board off".`,
    { runId }
  )
}

/**
 * Persist the Run's Board configuration and open its Board.
 *
 * Deliberately does not start or commit a transaction: the caller's `BEGIN IMMEDIATE` is what makes
 * "the Run exists" and "its configuration exists" the same fact, so a refusal anywhere in the
 * admission path rolls back both rows with the Run itself.
 */
export function writeRunBoardConfig(
  db: BoardDb,
  runId: string,
  config: BoardConfig
): RunBoardConfig {
  const record = boardConfigSchema.parse(config)
  const configHash = boardConfigHashOf(record)
  const createdAt = new Date().toISOString()
  db.db.prepare(INSERT_CONFIG_SQL).run(runId, configHash, JSON.stringify(record), createdAt)
  db.db.prepare(INSERT_BOARD_SQL).run(runId, createdAt, ...quotaColumns(record.quotas))
  return { runId, config: record, configHash, createdAt }
}

/**
 * The Run's configuration, or `undefined` when the Run never had one (ordinary / strict Run).
 *
 * Every disagreement between the two rows and the receipt is an invalid record, not "Board off": a
 * receipt that does not re-hash to its stored `config_hash`, a receipt that no longer parses, or a
 * configuration without its Board row would all otherwise be read as a silent downgrade — the same
 * fail-closed stance `readStartGrant` takes for a grant.
 */
export function readRunBoardConfig(db: BoardDb, runId: string): RunBoardConfig | undefined {
  const row = db.db
    .prepare(
      'SELECT config_hash, receipt, created_at FROM orchestration_board_configs WHERE run_id = ?'
    )
    .get(runId)
  if (!row) {
    return undefined
  }
  const parsedRow = configRowSchema.parse(row)
  let raw: unknown
  try {
    raw = JSON.parse(parsedRow.receipt)
  } catch {
    return invalidRunBoardConfigRecord(runId, 'receipt is not JSON')
  }
  const parsed = boardConfigSchema.safeParse(raw)
  if (!parsed.success) {
    return invalidRunBoardConfigRecord(
      runId,
      parsed.error.issues[0]?.message ?? 'receipt does not match the approved shape'
    )
  }
  if (boardConfigHashOf(parsed.data) !== parsedRow.config_hash) {
    return invalidRunBoardConfigRecord(runId, 'config_hash disagrees with the receipt')
  }
  const board = db.db.prepare(SELECT_BOARD_QUOTAS_SQL).get(runId) as
    | Record<string, unknown>
    | undefined
  if (!board) {
    return invalidRunBoardConfigRecord(runId, 'the Board row is missing')
  }
  // The receipt is the record, but quota accounting reads these columns, so a disagreement between
  // them is a damaged record rather than "use whichever is convenient". `trg_orchestration_boards_immutable`
  // refuses an UPDATE of the frozen half (the counters stay writable) and both rows have an insert-once
  // guard, so through the schema a drift is only creatable as the *first* INSERT for a Run or by a
  // process that dropped a trigger (review T11 N2; the same-UID boundary). This read-back is still the
  // check that keeps the materialised numbers tied to the frozen configuration, and the store calls it
  // on every admission (`assertBoardEnabled`).
  const expected = quotaColumns(parsed.data.quotas)
  const drifted = QUOTA_COLUMN_NAMES.findIndex((column, index) => board[column] !== expected[index])
  if (drifted !== -1) {
    return invalidRunBoardConfigRecord(
      runId,
      `the Board row's ${QUOTA_COLUMN_NAMES[drifted]} disagrees with the receipt`
    )
  }
  return {
    runId,
    config: parsed.data,
    configHash: parsedRow.config_hash,
    createdAt: parsedRow.created_at
  }
}

/** Receipt projection: a Run without a configuration is Board OFF, which is a state, not a guess. */
export function boardEnabledForRun(db: BoardDb, runId: string): boolean {
  return readRunBoardConfig(db, runId)?.config.boardEnabled ?? false
}

/** Receipt projection: `null` for a Run that never had a configuration. */
export function boardConfigHashForRun(db: BoardDb, runId: string): string | null {
  return readRunBoardConfig(db, runId)?.configHash ?? null
}
