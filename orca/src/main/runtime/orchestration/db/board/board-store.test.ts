import { afterEach, describe, expect, it } from 'vitest'
import type { OrchestrationDb } from '../orchestration-db'
import {
  appendBoardAccess,
  appendBoardPost,
  boardCounts,
  boardExportPage,
  closeBoard,
  listBoardPosts,
  readBoardAdminState,
  readBoardPost,
  revokeBoardMember
} from './board-store'
import {
  boardRowCounts,
  createBoardTestRun,
  createBoardlessTestRun,
  openMemoryBoardDatabase,
  readBoardRow,
  refusalOf
} from './board-test-fixture'

const author = { dispatchId: 'ctx_author', terminalId: 'term_author' }

describe('Board store', () => {
  let db: OrchestrationDb | undefined

  afterEach(() => {
    db?.close()
    db = undefined
  })

  function open(): OrchestrationDb {
    db = openMemoryBoardDatabase()
    return db
  }

  it('round-trips a post through append, metadata list and full read', () => {
    const database = open()
    const runId = createBoardTestRun(database).runId

    const appended = appendBoardPost(database, {
      runId,
      author,
      title: '  first finding  ',
      body: 'the body',
      tags: ['parser', 'bug']
    })

    expect(appended.post).toMatchObject({
      runId,
      seq: 1,
      authorDispatchId: 'ctx_author',
      authorTerminalId: 'term_author',
      title: 'first finding',
      tags: ['parser', 'bug'],
      bodyBytes: 8
    })
    expect(appended.post.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/)
    expect(appended.revision).toBe(1)

    const page = listBoardPosts(database, { runId })
    expect(page.posts).toEqual([appended.post])
    expect(page.nextSince).toBe(1)
    expect(page.hasMore).toBe(false)
    expect(page.highWater).toBe(1)

    expect(readBoardPost(database, runId, appended.post.postId)).toEqual({
      ...appended.post,
      body: 'the body'
    })
  })

  it('allocates a contiguous, never reused sequence and keeps counters exact', () => {
    const database = open()
    const runId = createBoardTestRun(database).runId

    const seqs = [0, 1, 2, 3, 4].map(
      (index) =>
        appendBoardPost(database, {
          runId,
          author,
          title: `post ${index}`,
          body: 'body'
        }).post.seq
    )

    expect(seqs).toEqual([1, 2, 3, 4, 5])
    expect(readBoardRow(database, runId)).toMatchObject({
      next_post_seq: 5,
      post_count: 5,
      body_bytes_total: 20,
      revision: 5,
      next_access_seq: 0,
      access_count: 0
    })
  })

  it('returns metadata only from a list page', () => {
    const database = open()
    const runId = createBoardTestRun(database).runId
    appendBoardPost(database, { runId, author, title: 'metadata only', body: 'secret body' })

    const [entry] = listBoardPosts(database, { runId }).posts
    expect(entry).not.toHaveProperty('body')
    expect(Object.keys(entry).sort()).toEqual(
      [
        'authorDispatchId',
        'authorTerminalId',
        'bodyBytes',
        'createdAt',
        'postId',
        'runId',
        'seq',
        'tags',
        'title'
      ].sort()
    )
  })

  it('walks since/limit/hasMore and clamps the limit to the Board row maximum', () => {
    const database = open()
    const runId = createBoardTestRun(database, {
      limits: { listDefaultLimit: 2, listMaxLimit: 3 }
    }).runId
    for (const index of [1, 2, 3, 4, 5]) {
      appendBoardPost(database, { runId, author, title: `post ${index}`, body: 'b' })
    }

    const first = listBoardPosts(database, { runId })
    expect(first.posts.map((post) => post.seq)).toEqual([1, 2])
    expect(first.nextSince).toBe(2)
    expect(first.hasMore).toBe(true)
    expect(first.highWater).toBe(5)

    const second = listBoardPosts(database, { runId, since: first.nextSince })
    expect(second.posts.map((post) => post.seq)).toEqual([3, 4])
    expect(second.hasMore).toBe(true)

    const third = listBoardPosts(database, { runId, since: second.nextSince })
    expect(third.posts.map((post) => post.seq)).toEqual([5])
    expect(third.hasMore).toBe(false)

    expect(listBoardPosts(database, { runId, limit: 99 }).posts).toHaveLength(3)
    expect(listBoardPosts(database, { runId, since: 5 }).posts).toEqual([])
    expect(listBoardPosts(database, { runId, since: 5 }).nextSince).toBe(5)
  })

  it('filters by tag and author without changing the cursor meaning', () => {
    const database = open()
    const runId = createBoardTestRun(database).runId
    appendBoardPost(database, { runId, author, title: 'a', body: 'b', tags: ['parser'] })
    appendBoardPost(database, { runId, author, title: 'c', body: 'd', tags: ['ui'] })
    appendBoardPost(database, {
      runId,
      author: { dispatchId: 'ctx_other', terminalId: 'term_other' },
      title: 'e',
      body: 'f',
      tags: ['parser']
    })

    expect(
      listBoardPosts(database, { runId, tag: 'parser' }).posts.map((post) => post.seq)
    ).toEqual([1, 3])
    expect(
      listBoardPosts(database, { runId, author: 'ctx_other' }).posts.map((post) => post.seq)
    ).toEqual([3])
    expect(listBoardPosts(database, { runId, tag: 'parser', since: 1 }).posts).toHaveLength(1)
  })

  it('keeps Runs isolated: a foreign post is a run mismatch and a foreign list is empty', () => {
    const database = open()
    const first = createBoardTestRun(database, { objective: 'first' }).runId
    const second = createBoardTestRun(database, { objective: 'second' }).runId
    const post = appendBoardPost(database, { runId: first, author, title: 'scoped', body: 'b' })

    expect(listBoardPosts(database, { runId: second }).posts).toEqual([])
    expect(refusalOf(() => readBoardPost(database, second, post.post.postId))).toMatchObject({
      code: 'board_run_mismatch',
      data: { runId: second, postId: post.post.postId }
    })

    // Unknown and foreign must be indistinguishable, so the refusal above is also the unknown case.
    expect(refusalOf(() => readBoardPost(database, second, 'bpost_unknown'))).toMatchObject({
      code: 'board_run_mismatch'
    })
  })

  it('refuses a Board-less or Board-off Run with board_disabled and writes nothing', () => {
    const database = open()
    const boardless = createBoardlessTestRun(database)
    const boardOff = createBoardOffRun(database)

    for (const runId of [boardless, boardOff]) {
      expect(
        refusalOf(() => appendBoardPost(database, { runId, author, title: 't', body: 'b' }))
      ).toMatchObject({
        code: 'board_disabled',
        data: { runId }
      })
      expect(refusalOf(() => listBoardPosts(database, { runId }))).toMatchObject({
        code: 'board_disabled'
      })
      expect(readBoardAdminState(database, runId)?.board.post_count ?? 0).toBe(0)
      expect(boardRowCounts(database, runId)).toEqual({ posts: 0, accesses: 0, revocations: 0 })
    }
    expect(readBoardAdminState(database, boardless)).toBeUndefined()
    // A Board-off Peer Run still owns its rows: disabled is a configuration state, not a missing row.
    expect(readBoardAdminState(database, boardOff)?.board.post_count).toBe(0)
  })

  it('closes one-way: later writes are board_closed, reads stay available, repeat is idempotent', () => {
    const database = open()
    const runId = createBoardTestRun(database).runId
    const post = appendBoardPost(database, { runId, author, title: 'before close', body: 'b' })

    const closed = closeBoard(database, {
      runId,
      authority: { role: 'run_owner', terminalHandle: 'term_coordinator' }
    })
    expect(closed.changed).toBe(true)
    expect(closed.closedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/)

    const again = closeBoard(database, {
      runId,
      authority: { role: 'run_owner', terminalHandle: 'term_coordinator' }
    })
    expect(again).toEqual({ closedAt: closed.closedAt, revision: closed.revision, changed: false })

    const before = boardRowCounts(database, runId)
    expect(
      refusalOf(() => appendBoardPost(database, { runId, author, title: 'after close', body: 'b' }))
    ).toMatchObject({
      code: 'board_closed',
      data: { runId, closedAt: closed.closedAt }
    })
    expect(boardRowCounts(database, runId)).toEqual(before)
    expect(readBoardRow(database, runId).revision).toBe(closed.revision)

    // A closed Board is still inspectable (§3.4): the read primitive does not refuse.
    expect(listBoardPosts(database, { runId }).posts.map((entry) => entry.postId)).toEqual([
      post.post.postId
    ])
    expect(readBoardPost(database, runId, post.post.postId).body).toBe('b')
  })

  it('revokes a member append-only and idempotently without touching Dispatch state', () => {
    const database = open()
    const runId = createBoardTestRun(database).runId

    const first = revokeBoardMember(database, {
      runId,
      dispatchId: 'ctx_revoked',
      authority: { role: 'run_owner', terminalHandle: 'term_coordinator' },
      reason: 'left the roster'
    })
    expect(first.changed).toBe(true)
    expect(first.revocation).toMatchObject({
      run_id: runId,
      dispatch_id: 'ctx_revoked',
      reason: 'left the roster'
    })
    const revision = readBoardRow(database, runId).revision

    const second = revokeBoardMember(database, {
      runId,
      dispatchId: 'ctx_revoked',
      authority: { role: 'run_owner', terminalHandle: 'term_coordinator' },
      reason: 'left the roster'
    })
    expect(second).toEqual({ revocation: first.revocation, revision, changed: false })
    expect(readBoardRow(database, runId).revision).toBe(revision)
    expect(boardRowCounts(database, runId).revocations).toBe(1)

    // The revocation alone fences the member: the store never consults Dispatch settlement.
    expect(
      refusalOf(() =>
        appendBoardPost(database, {
          runId,
          author: { dispatchId: 'ctx_revoked', terminalId: 'term_revoked' },
          title: 't',
          body: 'b'
        })
      )
    ).toMatchObject({
      code: 'board_member_revoked',
      data: { runId, dispatchId: 'ctx_revoked' }
    })
    expect(boardRowCounts(database, runId).posts).toBe(0)
  })

  it('exports access pages as descriptors only, without manufacturing a new access row', () => {
    const database = open()
    const runId = createBoardTestRun(database).runId
    const reader = { dispatchId: 'ctx_reader', terminalId: 'term_reader' }
    for (const index of [1, 2]) {
      appendBoardAccess(database, {
        runId,
        reader,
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
        responseBytes: 64 * index
      })
    }
    const accessesBefore = readBoardRow(database, runId).access_count

    const page1 = boardExportPage(database, { runId, kind: 'accesses', limit: 1 })
    expect(page1.accesses).toHaveLength(1)
    expect(page1.posts).toEqual([])
    expect(page1.hasMore).toBe(true)
    expect(page1.accesses[0]).toMatchObject({ readerDispatchId: 'ctx_reader', responseBytes: 64 })

    const page2 = boardExportPage(database, {
      runId,
      kind: 'accesses',
      snapshotRef: page1.snapshot.ref,
      cursor: page1.nextCursor,
      limit: 1
    })
    expect(page2.accesses).toHaveLength(1)
    expect(page2.hasMore).toBe(false)
    expect(page2.accesses[0].responseBytes).toBe(128)
    expect(page2.snapshotCounts).toEqual({ posts: 0, accesses: 2 })

    // Export is an observer read: it never records an access of its own.
    expect(readBoardRow(database, runId).access_count).toBe(accessesBefore)
  })

  it('reports inspection counters from the boards row', () => {
    const database = open()
    const runId = createBoardTestRun(database).runId
    appendBoardPost(database, { runId, author, title: 'counting', body: '12345' })

    expect(boardCounts(database, runId)).toEqual({
      postCount: 1,
      bodyBytesTotal: 5,
      accessCount: 0,
      accessBytesTotal: 0,
      revision: 1,
      closedAt: null
    })
    expect(readBoardAdminState(database, runId)).toMatchObject({
      limits: { titleMaxBytes: 200, bodyMaxBytes: 32_768, maxPosts: 4_096, listMaxLimit: 200 }
    })
  })

  it('runs the receipt recorder inside the write transaction and rolls back when it throws', () => {
    const database = open()
    const runId = createBoardTestRun(database).runId
    const observed: { inTransaction: boolean; revision: number }[] = []

    const appended = appendBoardPost(
      database,
      { runId, author, title: 'with receipt', body: 'b' },
      (receipt) => {
        observed.push({
          inTransaction: database.db.isTransaction,
          revision: receipt.kind === 'post' ? receipt.revision : -1
        })
        expect(receipt).toMatchObject({ kind: 'post', runId, postSeq: 1 })
      }
    )

    expect(observed).toEqual([{ inTransaction: true, revision: 1 }])
    expect(database.db.isTransaction).toBe(false)
    expect(readBoardPost(database, runId, appended.post.postId).title).toBe('with receipt')

    expect(() =>
      appendBoardPost(database, { runId, author, title: 'rolled back', body: 'b' }, () => {
        throw new Error('receipt store failed')
      })
    ).toThrow('receipt store failed')

    // The sequence allocation, the insert and the counters all belong to the same transaction.
    expect(readBoardRow(database, runId)).toMatchObject({
      next_post_seq: 1,
      post_count: 1,
      revision: 1
    })
    expect(boardRowCounts(database, runId).posts).toBe(1)
  })
})

/** A Board-off Peer Run: both rows exist, `boardEnabled` is false (§4.1 keeps the field explicit). */
function createBoardOffRun(db: OrchestrationDb): string {
  const run = db.createRun({
    objective: 'board off run',
    coordinatorHandle: 'term_off',
    coordinatorPaneKey: 'tab_off:leaf_off'
  })
  const receipt = JSON.stringify({
    schemaVersion: 1,
    boardEnabled: false,
    membershipPolicy: 'fixed_roster_v1',
    quotas: {}
  })
  db.db
    .prepare(
      `INSERT INTO orchestration_board_configs (run_id, config_hash, receipt, created_at)
       VALUES (?, ?, ?, datetime('now'))`
    )
    .run(run.id, 'board-off-hash', receipt)
  db.db
    .prepare(
      `INSERT INTO orchestration_boards (
         run_id, created_at, closed_at, revision, next_post_seq, next_access_seq, post_count,
         body_bytes_total, access_count, access_bytes_total, title_max_bytes, body_max_bytes,
         max_tags, tag_max_bytes, max_posts, max_body_bytes_total, max_access_rows, max_access_bytes,
         max_access_row_bytes, max_posts_per_worker_per_window,
         max_accesses_per_worker_per_window, rate_window_seconds, list_default_limit, list_max_limit
       ) VALUES (?, datetime('now'), NULL, 0, 0, 0, 0, 0, 0, 0, 200, 32768, 8, 32, 4096,
         134217728, 100000, 67108864, 16384, 10, 120, 60, 50, 200)`
    )
    .run(run.id)
  return run.id
}
