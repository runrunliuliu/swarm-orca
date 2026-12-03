import { afterEach, describe, expect, it } from 'vitest'
import type { OrchestrationDb } from '../orchestration-db'
import {
  appendBoardAccess,
  appendBoardPost,
  closeBoard,
  getBoardAccess,
  listBoardPosts,
  readBoardPost,
  replayBoardAccess
} from './board-store'
import {
  addBoardDispatch,
  boardRowCounts,
  createBoardTestRun,
  openMemoryBoardDatabase,
  readBoardRow,
  refusalOf
} from './board-test-fixture'

const author = { dispatchId: 'ctx_author', terminalId: 'term_author' }

describe('Board replay from an access descriptor', () => {
  let db: OrchestrationDb | undefined

  afterEach(() => {
    db?.close()
    db = undefined
  })

  function open(): OrchestrationDb {
    db = openMemoryBoardDatabase()
    return db
  }

  /** A Board Run plus the dispatch row every append now has to name (§3.2 Dispatch-in-Run). */
  function boardRun(
    database: OrchestrationDb,
    objective?: string,
    dispatchId = author.dispatchId
  ): string {
    const runId = createBoardTestRun(database, objective ? { objective } : {}).runId
    addBoardDispatch(database, runId, dispatchId)
    return runId
  }

  it('rebuilds the original list page cursor, hasMore and high-water marks', () => {
    const database = open()
    const runId = boardRun(database)
    for (const index of [1, 2, 3]) {
      appendBoardPost(database, { runId, author, title: `post ${index}`, body: `body ${index}` })
    }

    const page = listBoardPosts(database, { runId, limit: 2 })
    const access = appendBoardAccess(database, {
      runId,
      reader: author,
      operation: 'list',
      query: { since: 0, limit: 2, tag: null, author: null },
      returnedIds: page.posts.map((post) => post.postId),
      responseDescriptor: {
        schemaVersion: 1,
        kind: 'list',
        filters: { tag: null, author: null },
        since: 0,
        limit: 2,
        nextSince: page.nextSince,
        hasMore: page.hasMore,
        highWater: page.highWater
      },
      responseBytes: 512,
      receiptBytes: 0
    })

    const replay = replayBoardAccess(database, { runId, accessId: access.access.accessId })
    expect(replay.operation).toBe('list')
    if (replay.operation !== 'list') {
      throw new Error('unreachable')
    }
    expect(replay.page.nextSince).toBe(page.nextSince)
    expect(replay.page.hasMore).toBe(page.hasMore)
    expect(replay.page.highWater).toBe(page.highWater)
    expect(replay.page.posts).toEqual(page.posts)
    expect(replay.access).toEqual(getBoardAccess(database, runId, access.access.accessId))
  })

  it('rebuilds a read without re-running the query', () => {
    const database = open()
    const runId = boardRun(database)
    const post = appendBoardPost(database, { runId, author, title: 'read me', body: 'the body' })
    const access = appendBoardAccess(database, {
      runId,
      reader: author,
      operation: 'read',
      query: { postId: post.post.postId },
      returnedIds: [post.post.postId],
      responseDescriptor: { schemaVersion: 1, kind: 'read', postId: post.post.postId },
      responseBytes: post.post.bodyBytes,
      receiptBytes: 0
    })

    const replay = replayBoardAccess(database, { runId, accessId: access.access.accessId })
    expect(replay.operation).toBe('read')
    if (replay.operation !== 'read') {
      throw new Error('unreachable')
    }
    expect(replay.post).toEqual(readBoardPost(database, runId, post.post.postId))
    expect(replay.post.body).toBe('the body')
    expect(replay.access.responseBytes).toBe(8)
  })

  it('refuses an unknown or foreign access row explicitly instead of querying again', () => {
    const database = open()
    const first = boardRun(database, 'first')
    // `second` exists only to be a foreign Run for the lookup: it needs a Board, not a member.
    const second = createBoardTestRun(database, { objective: 'second' }).runId
    const access = appendBoardAccess(database, {
      runId: first,
      reader: author,
      operation: 'list',
      query: { since: 0, limit: 50, tag: null, author: null },
      returnedIds: [],
      responseDescriptor: {
        schemaVersion: 1,
        kind: 'list',
        filters: { tag: null, author: null },
        since: 0,
        limit: 50,
        nextSince: 0,
        hasMore: false,
        highWater: 0
      },
      responseBytes: 0,
      receiptBytes: 0
    })
    const before = boardRowCounts(database, first)

    expect(refusalOf(() => getBoardAccess(database, first, 'bacc_does_not_exist'))).toMatchObject({
      code: 'board_replay_unavailable'
    })
    // Another Run's access id is refused identically: the two cases must not be distinguishable.
    expect(refusalOf(() => getBoardAccess(database, second, access.access.accessId))).toMatchObject(
      { code: 'board_replay_unavailable' }
    )
    expect(
      refusalOf(() =>
        replayBoardAccess(database, { runId: second, accessId: access.access.accessId })
      )
    ).toMatchObject({ code: 'board_replay_unavailable' })
    expect(boardRowCounts(database, first)).toEqual(before)
  })

  it('refuses a replay that references a post of another Run, never falling back to a fresh query', () => {
    const database = open()
    const first = boardRun(database, 'first')
    const foreignAuthor = { dispatchId: 'ctx_foreign', terminalId: 'term_foreign' }
    const second = boardRun(database, 'second', foreignAuthor.dispatchId)
    const foreignPost = appendBoardPost(database, {
      runId: second,
      author: foreignAuthor,
      title: 'foreign',
      body: 'b'
    })
    // The recorded page claims a post this Run cannot have returned.
    const access = appendBoardAccess(database, {
      runId: first,
      reader: author,
      operation: 'list',
      query: { since: 0, limit: 50, tag: null, author: null },
      returnedIds: [foreignPost.post.postId],
      responseDescriptor: {
        schemaVersion: 1,
        kind: 'list',
        filters: { tag: null, author: null },
        since: 0,
        limit: 50,
        nextSince: 1,
        hasMore: false,
        highWater: 1
      },
      responseBytes: 128,
      receiptBytes: 0
    })
    const before = boardRowCounts(database, first)

    expect(
      refusalOf(() =>
        replayBoardAccess(database, { runId: first, accessId: access.access.accessId })
      )
    ).toMatchObject({
      code: 'board_replay_unavailable',
      data: { runId: first, postId: foreignPost.post.postId }
    })
    // A refusal is not a query: the descriptor and the counters are untouched.
    expect(boardRowCounts(database, first)).toEqual(before)
    expect(readBoardRow(database, first).revision).toBe(1)
  })

  it('reauthorizes the closed state on replay', () => {
    const database = open()
    const runId = boardRun(database)
    const post = appendBoardPost(database, { runId, author, title: 'before close', body: 'b' })
    const access = appendBoardAccess(database, {
      runId,
      reader: author,
      operation: 'read',
      query: { postId: post.post.postId },
      returnedIds: [post.post.postId],
      responseDescriptor: { schemaVersion: 1, kind: 'read', postId: post.post.postId },
      responseBytes: 1,
      receiptBytes: 0
    })
    closeBoard(database, { runId, authority: { role: 'run_owner' } })

    expect(
      refusalOf(() => replayBoardAccess(database, { runId, accessId: access.access.accessId }))
    ).toMatchObject({ code: 'board_closed' })
  })
})
