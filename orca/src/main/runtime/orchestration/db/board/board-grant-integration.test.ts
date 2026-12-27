// The seam between T1's writer and T2's reader, exercised once end to end (review P2-4).
//
// Every other Board test builds its rows through `board-test-fixture.ts`, which cannot fail if
// `writeRunBoardConfig` and `assertBoardEnabled` disagree about a column name or the receipt shape. This
// file mints a grant whose `boardConfig` is the frozen constant, creates the Run through the production
// path, and then admits a post against the row T1 wrote.
import { afterEach, describe, expect, it } from 'vitest'
import {
  BOARD_CONFIG_QUOTAS,
  boardConfigHashOf,
  type BoardConfig,
  type BoardConfigV1
} from '../../board-config'
import { insertStartGrant, objectiveHashOf, type StartGrant } from '../../start-grant-policy'
import type { OrchestrationDb } from '../orchestration-db'
import { boardEnabledForRun } from './run-board-config'
import { appendBoardPost, boardCounts, listBoardPosts } from './board-store'
import {
  FROZEN_BOARD_LIMITS,
  addBoardDispatch,
  boardRowCounts,
  openMemoryBoardDatabase,
  readBoardRow,
  refusalOf
} from './board-test-fixture'

const OBJECTIVE = 'run a peer trial with a Board'
const GRANT = '2f6f2b0e-3a4c-4b6f-9a9f-1f0f9c3f5d21'

const authority = {
  terminalHandle: 'term_coord',
  paneKey: 'tab:1aaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  processIncarnation: 'pty-term_coord:1',
  launchTokenHash: 'c'.repeat(64),
  hostScope: { kind: 'local' as const, hostId: 'local' as const }
}

function boardConfig(overrides: Partial<BoardConfigV1> = {}): BoardConfig {
  const base: BoardConfigV1 = {
    schemaVersion: 1,
    boardEnabled: true,
    membershipPolicy: 'fixed_roster_v1',
    quotas: { ...BOARD_CONFIG_QUOTAS }
  }
  return { ...base, ...overrides }
}

function grant(config: BoardConfig, grantId = GRANT): StartGrant {
  return {
    schemaVersion: 1,
    kind: 'start_grant',
    grantId,
    objectiveText: OBJECTIVE,
    objectiveHash: objectiveHashOf(OBJECTIVE),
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
    boardConfig: config,
    boardConfigHash: boardConfigHashOf(config)
  }
}

describe('A granted Board configuration admits a post through the production writer', () => {
  let db: OrchestrationDb | undefined

  afterEach(() => {
    db?.close()
    db = undefined
  })

  function open(): OrchestrationDb {
    db = openMemoryBoardDatabase()
    return db
  }

  function createRun(database: OrchestrationDb, config: BoardConfig, grantId = GRANT): string {
    insertStartGrant(database, grant(config, grantId))
    const { run } = database.createGrantedRun({
      objective: OBJECTIVE,
      coordinatorHandle: authority.terminalHandle,
      coordinatorPaneKey: authority.paneKey,
      startGrant: { grantId, authority }
    })
    return run.id
  }

  it('writes the frozen numbers T1 stores and T2 enforces, then appends seq 1', () => {
    const database = open()
    const runId = createRun(database, boardConfig())

    expect(boardEnabledForRun(database, runId)).toBe(true)
    // The materialised row is the one the enforcement path reads, and it equals the frozen constant.
    expect(readBoardRow(database, runId)).toMatchObject({
      body_max_bytes: BOARD_CONFIG_QUOTAS.bodyMaxBytes,
      max_access_row_bytes: BOARD_CONFIG_QUOTAS.maxAccessRowBytes,
      list_max_limit: BOARD_CONFIG_QUOTAS.listMaxLimit,
      post_count: 0,
      next_post_seq: 0
    })

    const member = { dispatchId: 'ctx_member', terminalId: 'term_member' }
    addBoardDispatch(database, runId, member.dispatchId)
    const appended = appendBoardPost(database, {
      runId,
      author: member,
      title: 'first post on a granted Board',
      body: 'b'
    })

    expect(appended.post.seq).toBe(1)
    expect(appended.postCount).toBe(1)
    expect(readBoardRow(database, runId)).toMatchObject({
      post_count: 1,
      next_post_seq: 1,
      revision: 1
    })
    expect(boardCounts(database, runId).postCount).toBe(1)
    expect(listBoardPosts(database, { runId }).posts.map((post) => post.seq)).toEqual([1])
    // And the bounds the store enforces are the frozen ones, not a copy the fixture invented.
    expect(readBoardRow(database, runId).body_max_bytes).toBe(FROZEN_BOARD_LIMITS.bodyMaxBytes)
  })

  it('admits nothing on a granted Run whose configuration says Board off', () => {
    const database = open()
    const runId = createRun(
      database,
      boardConfig({ boardEnabled: false }),
      '3a7f2c19-8f2e-4b53-9f5f-6f0f9c3f5d21'
    )

    expect(boardEnabledForRun(database, runId)).toBe(false)
    const member = { dispatchId: 'ctx_member', terminalId: 'term_member' }
    addBoardDispatch(database, runId, member.dispatchId)
    expect(
      refusalOf(() => appendBoardPost(database, { runId, author: member, title: 't', body: 'b' }))
    ).toMatchObject({ code: 'board_disabled', data: { runId } })
    expect(boardRowCounts(database, runId)).toEqual({ posts: 0, accesses: 0, revocations: 0 })
  })
})
