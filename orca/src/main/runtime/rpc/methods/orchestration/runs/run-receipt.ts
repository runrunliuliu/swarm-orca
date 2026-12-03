import type { OrchestrationDb } from '../../../../orchestration/db'
import { readRunBoardConfig } from '../../../../orchestration/db/board/run-board-config'
import type { RunRow } from '../../../../orchestration/types'

// Why: home_database and coordinator_pane_key are runtime routing state; no caller reads them.
// The coordinator's Orca session id stays off the wire until a reader needs it; publishing it is a wire change.
const INTERNAL_RUN_COLUMNS = [
  'home_database',
  'coordinator_pane_key',
  'coordinator_orca_session_id',
  'coordinator_orca_session_id_generation'
] as const

/**
 * The Board half of a Run receipt: the configuration's hash (so a client can prove which approval the
 * Run runs under without being handed the whole configuration) and whether the Board is on. Both are
 * read from the Run's immutable configuration; a Run that never had one reports `false` / `null`,
 * which is the ordinary (non-peer, non-strict) case and not an unknown.
 */
export type RunBoardReceipt = {
  boardEnabled: boolean
  boardConfigHash: string | null
}

export type RunReceipt = Omit<RunRow, (typeof INTERNAL_RUN_COLUMNS)[number]> &
  Partial<RunBoardReceipt>

/**
 * `board` is optional so the many call sites that project an ordinary Run keep their exact shape; a
 * granted Run passes `runBoardReceiptOf(...)` and gains the two fields last, after the Run columns.
 */
/**
 * `exposeRun` keeps its one-argument shape (it is used as a `map` callback over listed Runs), and a
 * Run that has a configuration uses `exposeRunWithBoard`, which appends the two fields after the Run
 * columns so the receipt keeps its existing order.
 */
export function exposeRun(run: RunRow): RunReceipt {
  return stripInternalColumns(run) as RunReceipt
}

export function exposeRunWithBoard(run: RunRow, board: RunBoardReceipt): RunReceipt {
  return { ...(stripInternalColumns(run) as RunReceipt), ...board }
}

function stripInternalColumns(run: RunRow): Partial<RunRow> {
  const exposed: Partial<RunRow> = { ...run }
  for (const column of INTERNAL_RUN_COLUMNS) {
    delete exposed[column]
  }
  return exposed
}

/**
 * Read the projection off the persisted configuration, not off the grant: the Run's own immutable row
 * is what its Board quotas were materialised from, and it is the only thing a replay can compare
 * against. A row that cannot be read throws (`start_grant_board_config_invalid`); it never reports
 * "Board off" for a Run that may have one.
 */
export function runBoardReceiptOf(
  db: Pick<OrchestrationDb, 'db'>,
  runId: string
): RunBoardReceipt {
  const persisted = readRunBoardConfig(db, runId)
  return persisted === undefined
    ? { boardEnabled: false, boardConfigHash: null }
    : { boardEnabled: persisted.config.boardEnabled, boardConfigHash: persisted.configHash }
}
