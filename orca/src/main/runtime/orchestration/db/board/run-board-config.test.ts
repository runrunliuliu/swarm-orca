import { afterEach, describe, expect, it } from 'vitest'
import { OrchestrationDb } from '../orchestration-db'
import {
  boardConfigHashOf,
  BOARD_CONFIG_QUOTAS,
  type BoardConfig,
  type BoardConfigV1
} from '../../board-config'
import {
  boardConfigHashForRun,
  boardEnabledForRun,
  readRunBoardConfig,
  writeRunBoardConfig
} from './run-board-config'
import { assertBoardEnabled } from './board-admin-state'
import { insertBoardRow, writeBoardConfigRow } from './board-test-fixture'

function config(overrides: Partial<BoardConfigV1> = {}): BoardConfig {
  const base: BoardConfigV1 = {
    schemaVersion: 1,
    boardEnabled: true,
    membershipPolicy: 'fixed_roster_v1',
    quotas: { ...BOARD_CONFIG_QUOTAS }
  }
  return { ...base, ...overrides }
}

function expectRefusal(fn: () => unknown, code: string): void {
  try {
    fn()
  } catch (error) {
    expect(error).toMatchObject({ code })
    return
  }
  throw new Error(`expected a ${code} refusal`)
}

describe('Run Board configuration store', () => {
  let db: OrchestrationDb

  afterEach(() => {
    db?.close()
  })

  function open(): OrchestrationDb {
    db = new OrchestrationDb(':memory:')
    return db
  }

  function newRun(): string {
    return db.createRun({
      objective: 'peer run with a Board',
      coordinatorHandle: 'term_coord',
      coordinatorPaneKey: null
    }).id
  }

  const count = (sql: string): number => (db.db.prepare(sql).get() as { n: number }).n

  it('writes and reads the configuration back unchanged', () => {
    open()
    const runId = newRun()
    const written = writeRunBoardConfig(db, runId, config())

    expect(written.runId).toBe(runId)
    expect(written.config).toEqual(config())
    expect(written.configHash).toBe(boardConfigHashOf(config()))
    expect(Number.isNaN(Date.parse(written.createdAt))).toBe(false)

    expect(readRunBoardConfig(db, runId)).toEqual(written)
    expect(boardEnabledForRun(db, runId)).toBe(true)
    expect(boardConfigHashForRun(db, runId)).toBe(written.configHash)
  })

  it('materialises the fourteen quota columns from the configuration', () => {
    open()
    const runId = newRun()
    writeRunBoardConfig(db, runId, config({ boardEnabled: false }))

    const quotas = db.db
      .prepare(
        `SELECT title_max_bytes AS titleMaxBytes, body_max_bytes AS bodyMaxBytes,
           max_tags AS maxTags, tag_max_bytes AS tagMaxBytes, max_posts AS maxPosts,
           max_body_bytes_total AS maxBodyBytesTotal, max_access_rows AS maxAccessRows,
           max_access_bytes AS maxAccessBytes, max_access_row_bytes AS maxAccessRowBytes,
           max_posts_per_worker_per_window AS maxPostsPerWorkerPerWindow,
           max_accesses_per_worker_per_window AS maxAccessesPerWorkerPerWindow,
           rate_window_seconds AS rateWindowSeconds, list_default_limit AS listDefaultLimit,
           list_max_limit AS listMaxLimit
         FROM orchestration_boards WHERE run_id = ?`
      )
      .get(runId) as Record<keyof typeof BOARD_CONFIG_QUOTAS, number>
    expect(quotas).toEqual(BOARD_CONFIG_QUOTAS)

    // A new Board starts empty and open; the counters belong to the Board store, not to this writer.
    expect(
      db.db
        .prepare(
          `SELECT revision, next_post_seq, next_access_seq, post_count, body_bytes_total,
             access_count, access_bytes_total, closed_at
           FROM orchestration_boards WHERE run_id = ?`
        )
        .get(runId)
    ).toEqual({
      revision: 0,
      next_post_seq: 0,
      next_access_seq: 0,
      post_count: 0,
      body_bytes_total: 0,
      access_count: 0,
      access_bytes_total: 0,
      closed_at: null
    })
  })

  it('is immutable: the configuration row cannot be updated or deleted', () => {
    open()
    const runId = newRun()
    writeRunBoardConfig(db, runId, config())

    expect(() =>
      db.db
        .prepare('UPDATE orchestration_board_configs SET config_hash = ? WHERE run_id = ?')
        .run('0'.repeat(64), runId)
    ).toThrowError(/board_config_immutable/)
    expect(() =>
      db.db.prepare('DELETE FROM orchestration_board_configs WHERE run_id = ?').run(runId)
    ).toThrowError(/board_config_immutable/)
    // A second configuration for one Run is a different Run's approval, not an edit; the insert-once
    // guard refuses it before the primary-key constraint would (review T11 N2).
    expect(() => writeRunBoardConfig(db, runId, config({ boardEnabled: false }))).toThrowError(
      /board_config_immutable/
    )
    expect(readRunBoardConfig(db, runId)?.config).toEqual(config())
  })

  it('refuses INSERT OR REPLACE on a configured Run and cannot flip Board-off to enabled', () => {
    open()
    // Measured residual before the insert-once guard: one INSERT OR REPLACE on the configuration row
    // flipped a Board-off Run to usable, and the reverse direction disabled an enabled Board. Both
    // statements are refused now, and the production gate still reads the original receipt.
    const enabledRun = newRun()
    writeRunBoardConfig(db, enabledRun, config())
    const enabledRow = db.db
      .prepare(
        'SELECT config_hash, receipt, created_at FROM orchestration_board_configs WHERE run_id = ?'
      )
      .get(enabledRun)
    const offReceipt = JSON.stringify(config({ boardEnabled: false }))

    for (const statement of [
      `INSERT OR REPLACE INTO orchestration_board_configs (run_id, config_hash, receipt, created_at)
       VALUES (?, ?, ?, ?)`,
      `REPLACE INTO orchestration_board_configs (run_id, config_hash, receipt, created_at)
       VALUES (?, ?, ?, ?)`,
      `INSERT INTO orchestration_board_configs (run_id, config_hash, receipt, created_at)
       VALUES (?, ?, ?, ?)`
    ]) {
      expect(() =>
        db.db
          .prepare(statement)
          .run(
            enabledRun,
            boardConfigHashOf(config({ boardEnabled: false })),
            offReceipt,
            new Date().toISOString()
          )
      ).toThrowError(/board_config_immutable/)
    }
    expect(
      db.db
        .prepare(
          'SELECT config_hash, receipt, created_at FROM orchestration_board_configs WHERE run_id = ?'
        )
        .get(enabledRun)
    ).toEqual(enabledRow)
    expect(assertBoardEnabled(db, enabledRun).board.closed_at).toBeNull()

    const boardOffRun = newRun()
    writeRunBoardConfig(db, boardOffRun, config({ boardEnabled: false }))
    expect(() =>
      db.db
        .prepare(
          `INSERT OR REPLACE INTO orchestration_board_configs (run_id, config_hash, receipt, created_at)
           VALUES (?, ?, ?, ?)`
        )
        .run(
          boardOffRun,
          boardConfigHashOf(config()),
          JSON.stringify(config()),
          new Date().toISOString()
        )
    ).toThrowError(/board_config_immutable/)
    expect(readRunBoardConfig(db, boardOffRun)?.config.boardEnabled).toBe(false)
    expectRefusal(() => assertBoardEnabled(db, boardOffRun), 'board_disabled')
  })

  it('reports a Run without a configuration as Board off, not as an unknown', () => {
    open()
    const runId = newRun()
    expect(readRunBoardConfig(db, runId)).toBeUndefined()
    expect(boardEnabledForRun(db, runId)).toBe(false)
    expect(boardConfigHashForRun(db, runId)).toBeNull()
  })

  it('reads an unreadable receipt as an invalid record, never as "Board off"', () => {
    open()
    const runId = newRun()
    db.db
      .prepare(
        'INSERT INTO orchestration_board_configs (run_id, config_hash, receipt, created_at) VALUES (?, ?, ?, ?)'
      )
      .run(runId, boardConfigHashOf(config()), '{"schemaVersion":1}', new Date().toISOString())
    expectRefusal(() => readRunBoardConfig(db, runId), 'start_grant_board_config_invalid')
    expectRefusal(() => boardEnabledForRun(db, runId), 'start_grant_board_config_invalid')
  })

  it('reads a hash that disagrees with its receipt as an invalid record', () => {
    open()
    const runId = newRun()
    db.db
      .prepare(
        'INSERT INTO orchestration_board_configs (run_id, config_hash, receipt, created_at) VALUES (?, ?, ?, ?)'
      )
      .run(runId, '0'.repeat(64), JSON.stringify(config()), new Date().toISOString())
    expectRefusal(() => readRunBoardConfig(db, runId), 'start_grant_board_config_invalid')
  })

  it('reads a configuration without its Board row as an invalid record', () => {
    open()
    const runId = newRun()
    db.db
      .prepare(
        'INSERT INTO orchestration_board_configs (run_id, config_hash, receipt, created_at) VALUES (?, ?, ?, ?)'
      )
      .run(runId, boardConfigHashOf(config()), JSON.stringify(config()), new Date().toISOString())
    expectRefusal(() => readRunBoardConfig(db, runId), 'start_grant_board_config_invalid')
  })

  it('reads a Board row whose quotas drifted from the receipt as an invalid record', () => {
    open()
    const runId = newRun()
    // The quota columns are guarded on UPDATE, and the counter row now also refuses a second INSERT for
    // the same Run and any DELETE (review B1). So the drifted state is created the only way a wrong
    // writer could still create it: as the *first and only* insert for this Run, alongside the receipt.
    // The reader must still refuse it rather than enforce a limit that was never approved.
    writeBoardConfigRow(db, runId, true)
    insertBoardRow(db, runId, { body_max_bytes: 1 })
    expectRefusal(() => readRunBoardConfig(db, runId), 'start_grant_board_config_invalid')
  })

  it('writes both rows or neither when the caller rolls back', () => {
    open()
    const runId = newRun()
    const configsBefore = count('SELECT COUNT(*) AS n FROM orchestration_board_configs')
    const boardsBefore = count('SELECT COUNT(*) AS n FROM orchestration_boards')
    db.db.exec('BEGIN IMMEDIATE')
    writeRunBoardConfig(db, runId, config())
    db.db.exec('ROLLBACK')
    expect(count('SELECT COUNT(*) AS n FROM orchestration_board_configs')).toBe(configsBefore)
    expect(count('SELECT COUNT(*) AS n FROM orchestration_boards')).toBe(boardsBefore)
    expect(readRunBoardConfig(db, runId)).toBeUndefined()
  })
})
