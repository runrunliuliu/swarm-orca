import { afterEach, describe, expect, it } from 'vitest'
import { OrchestrationDb } from '../orchestration-db'
import {
  bindStartGrantToRun,
  insertStartGrant,
  objectiveHashOf,
  type StartGrant
} from '../../start-grant-policy'
import {
  boardConfigHashOf,
  BOARD_CONFIG_QUOTAS,
  type BoardConfig,
  type BoardConfigV1
} from '../../board-config'
import { readRunBoardConfig, writeRunBoardConfig } from '../board/run-board-config'
import {
  exposeRunWithBoard,
  runBoardReceiptOf
} from '../../../rpc/methods/orchestration/runs/run-receipt'

const OBJECTIVE = 'run a peer trial with a Board'
const GRANT = '2f6f2b0e-3a4c-4b6f-9a9f-1f0f9c3f5d21'

const authority = {
  terminalHandle: 'term_coord',
  paneKey: 'tab:1aaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  processIncarnation: 'pty-term_coord:1',
  launchTokenHash: 'c'.repeat(64),
  hostScope: { kind: 'local' as const, hostId: 'local' as const }
}

function config(overrides: Partial<BoardConfigV1> = {}): BoardConfig {
  const base: BoardConfigV1 = {
    schemaVersion: 1,
    boardEnabled: true,
    membershipPolicy: 'fixed_roster_v1',
    quotas: { ...BOARD_CONFIG_QUOTAS }
  }
  return { ...base, ...overrides }
}

/** A grant as the record carries it. `board` is the pair, or `undefined` for a historical grant. */
function grant(board: BoardConfig | undefined, overrides: Partial<StartGrant> = {}): StartGrant {
  const objectiveText = overrides.objectiveText ?? OBJECTIVE
  return {
    schemaVersion: 1,
    kind: 'start_grant',
    grantId: overrides.grantId ?? GRANT,
    objectiveText,
    objectiveHash: objectiveHashOf(objectiveText),
    taskSource: { path: '/tmp/approval.md', sha256: 'a'.repeat(64) },
    authorizationRefs: [],
    maxWorkers: 8,
    repos: [{ repoId: 'repo-1', worktreeIds: null }],
    writableRoots: [],
    spend: { kind: 'none' },
    deadline: new Date(Date.now() + 3_600_000).toISOString(),
    minter: { ...authority },
    mintedAt: new Date(Date.now() - 60_000).toISOString(),
    executionAuthorized: false,
    ...(board ? { boardConfig: board, boardConfigHash: boardConfigHashOf(board) } : {}),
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

describe('Run create under a granted Board configuration', () => {
  let db: OrchestrationDb
  let baseline: RowCounts

  type RowCounts = {
    runs: number
    configs: number
    boards: number
    posts: number
    accesses: number
  }

  const countOf = (sql: string): number => (db.db.prepare(sql).get() as { n: number }).n
  const rowCounts = (): RowCounts => ({
    runs: countOf('SELECT COUNT(*) AS n FROM runs'),
    configs: countOf('SELECT COUNT(*) AS n FROM orchestration_board_configs'),
    boards: countOf('SELECT COUNT(*) AS n FROM orchestration_boards'),
    posts: countOf('SELECT COUNT(*) AS n FROM orchestration_board_posts'),
    accesses: countOf('SELECT COUNT(*) AS n FROM orchestration_board_accesses')
  })

  afterEach(() => {
    db?.close()
  })

  function open(): OrchestrationDb {
    db = new OrchestrationDb(':memory:')
    // Opening materialises the compatibility Run; every assertion below is a delta.
    baseline = rowCounts()
    return db
  }

  const create = (grantId = GRANT, caller = authority) =>
    db.createGrantedRun({
      objective: OBJECTIVE,
      coordinatorHandle: caller.terminalHandle,
      coordinatorPaneKey: caller.paneKey,
      startGrant: { grantId, authority: caller }
    })

  it('persists the grant configuration and opens the Board in the Run transaction', () => {
    open()
    insertStartGrant(db, grant(config()))
    const { run, replayed } = create()

    expect(replayed).toBe(false)
    expect(rowCounts()).toMatchObject({
      runs: baseline.runs + 1,
      configs: baseline.configs + 1,
      boards: baseline.boards + 1,
      posts: baseline.posts,
      accesses: baseline.accesses
    })
    expect(readRunBoardConfig(db, run.id)).toMatchObject({
      runId: run.id,
      config: config(),
      configHash: boardConfigHashOf(config())
    })
    expect(
      db.db
        .prepare('SELECT body_max_bytes AS v FROM orchestration_boards WHERE run_id = ?')
        .get(run.id)
    ).toEqual({ v: BOARD_CONFIG_QUOTAS.bodyMaxBytes })
  })

  it('projects boardEnabled and the configuration hash into the Run receipt', () => {
    open()
    insertStartGrant(db, grant(config({ boardEnabled: false })))
    const { run } = create()
    const receipt = exposeRunWithBoard(run, runBoardReceiptOf(db, run.id))

    // A Board-OFF peer Run still carries the approval's configuration hash; it is not "no Board".
    expect(receipt).toMatchObject({
      id: run.id,
      boardEnabled: false,
      boardConfigHash: boardConfigHashOf(config({ boardEnabled: false }))
    })
    expect(receipt).not.toHaveProperty('home_database')
  })

  it('replays the same create without a second Run, configuration or Board', () => {
    open()
    insertStartGrant(db, grant(config()))
    const first = create()
    const after = rowCounts()

    const replay = create()
    expect(replay.replayed).toBe(true)
    expect(replay.run.id).toBe(first.run.id)
    expect(rowCounts()).toEqual(after)
  })

  it('refuses a replay whose persisted configuration differs, and writes nothing', () => {
    open()
    // A Run created before the grant carried its configuration, then bound to it: the persisted
    // configuration is what the Run runs with, so the approval is the half that is out of date.
    const existing = db.createRun({
      objective: OBJECTIVE,
      coordinatorHandle: authority.terminalHandle,
      coordinatorPaneKey: authority.paneKey
    })
    writeRunBoardConfig(db, existing.id, config({ boardEnabled: false }))
    insertStartGrant(db, grant(config({ boardEnabled: true })))
    bindStartGrantToRun(db, {
      grantId: GRANT,
      runId: existing.id,
      boundAuthority: authority
    })
    const before = rowCounts()

    expectRefusal(() => create(), 'start_grant_board_config_mismatch')
    expect(rowCounts()).toEqual(before)
    // The Run keeps the configuration it was created with; the refusal did not touch it.
    expect(readRunBoardConfig(db, existing.id)?.config.boardEnabled).toBe(false)
  })

  it('refuses a replay when the Run has no configuration at all', () => {
    open()
    const existing = db.createRun({
      objective: OBJECTIVE,
      coordinatorHandle: authority.terminalHandle,
      coordinatorPaneKey: authority.paneKey
    })
    insertStartGrant(db, grant(config()))
    bindStartGrantToRun(db, {
      grantId: GRANT,
      runId: existing.id,
      boundAuthority: authority
    })
    const before = rowCounts()

    expectRefusal(() => create(), 'start_grant_board_config_mismatch')
    expect(rowCounts()).toEqual(before)
    expect(readRunBoardConfig(db, existing.id)).toBeUndefined()
  })

  it('refuses a replay whose persisted configuration cannot be read', () => {
    open()
    const existing = db.createRun({
      objective: OBJECTIVE,
      coordinatorHandle: authority.terminalHandle,
      coordinatorPaneKey: authority.paneKey
    })
    // A receipt that no longer parses is a damaged record, not "Board off": replaying under it would
    // hand back a Run whose configuration this grant cannot confirm.
    db.db
      .prepare(
        'INSERT INTO orchestration_board_configs (run_id, config_hash, receipt, created_at) VALUES (?, ?, ?, ?)'
      )
      .run(
        existing.id,
        boardConfigHashOf(config()),
        '{"schemaVersion":1}',
        new Date().toISOString()
      )
    insertStartGrant(db, grant(config()))
    bindStartGrantToRun(db, {
      grantId: GRANT,
      runId: existing.id,
      boundAuthority: authority
    })
    const before = rowCounts()

    expectRefusal(() => create(), 'start_grant_board_config_invalid')
    expect(rowCounts()).toEqual(before)
  })

  it('still creates an ordinary Run under a historical grant with no configuration', () => {
    open()
    insertStartGrant(db, grant(undefined))
    const { run, replayed } = create()

    expect(replayed).toBe(false)
    expect(rowCounts()).toMatchObject({
      runs: baseline.runs + 1,
      configs: baseline.configs,
      boards: baseline.boards
    })
    expect(readRunBoardConfig(db, run.id)).toBeUndefined()
    expect(exposeRunWithBoard(run, runBoardReceiptOf(db, run.id))).toMatchObject({
      boardEnabled: false,
      boardConfigHash: null
    })
  })

  it('refuses a one-sided pair before any write', () => {
    open()
    // The writer refuses an unparseable record, so a one-sided pair can only appear as a damaged row;
    // the refusal is the record-level one §4.2 names for the Board pair, never "no configuration".
    db.db.prepare('INSERT INTO start_grants (grant_id, receipt) VALUES (?, ?)').run(
      GRANT,
      JSON.stringify({
        ...grant(undefined),
        boardConfig: config()
      })
    )
    const before = rowCounts()

    expectRefusal(() => create(), 'start_grant_board_config_invalid')
    expect(rowCounts()).toEqual(before)
  })

  it('leaves ordinary creates Board-off even while a grant exists', () => {
    open()
    insertStartGrant(db, grant(config()))
    const run = db.createRun({
      objective: OBJECTIVE,
      coordinatorHandle: authority.terminalHandle,
      coordinatorPaneKey: authority.paneKey
    })

    expect(readRunBoardConfig(db, run.id)).toBeUndefined()
    expect(exposeRunWithBoard(run, runBoardReceiptOf(db, run.id))).toMatchObject({
      boardEnabled: false,
      boardConfigHash: null
    })
  })
})
