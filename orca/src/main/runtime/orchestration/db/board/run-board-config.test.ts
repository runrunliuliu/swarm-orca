import { afterEach, describe, expect, it } from 'vitest'
import { OrchestrationDb } from '../orchestration-db'
import { boardConfigHashOf, BOARD_CONFIG_QUOTAS, type BoardConfig } from '../../board-config'
import {
  boardConfigHashForRun,
  boardEnabledForRun,
  readRunBoardConfig,
  writeRunBoardConfig
} from './run-board-config'
import { insertBoardRow } from './board-test-fixture'

function config(overrides: Partial<BoardConfig> = {}): BoardConfig {
  return {
    schemaVersion: 1,
    boardEnabled: true,
    membershipPolicy: 'fixed_roster_v1',
    quotas: { ...BOARD_CONFIG_QUOTAS },
    ...overrides
  }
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
    // A second configuration for one Run is a different Run's approval, not an edit.
    expect(() => writeRunBoardConfig(db, runId, config({ boardEnabled: false }))).toThrowError(
      /UNIQUE|PRIMARY KEY|constraint/i
    )
    expect(readRunBoardConfig(db, runId)?.config).toEqual(config())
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
    writeRunBoardConfig(db, runId, config())
    // The quota columns are guarded by `trg_orchestration_boards_immutable`, so an UPDATE can no longer
    // desync them — the state is now reachable only by a writer that bypassed `writeRunBoardConfig`
    // entirely, which is what a re-INSERT models (the trigger guards UPDATE, and the row's PK is the
    // Run). The reader must still refuse it rather than enforce a limit that was never approved.
    db.db.prepare('DELETE FROM orchestration_boards WHERE run_id = ?').run(runId)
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
