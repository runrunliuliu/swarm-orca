import { afterEach, describe, expect, it } from 'vitest'
import type { OrchestrationDb } from '../orchestration-db'
import { appendBoardAccess, appendBoardPost, replayBoardAccess } from './board-store'
import type { BoardAccessAppendInput } from './board-store'
import type { BoardAuthor, BoardMutationReceipt } from './board-types'
import {
  addBoardDispatch,
  boardRowCounts,
  createBoardTestRun,
  FROZEN_BOARD_LIMITS,
  openMemoryBoardDatabase,
  readBoardRow,
  refusalOf
} from './board-test-fixture'
import { seedBoardAccesses, seedBoardPosts } from './board-test-seed'

/**
 * The frozen bounds, each refused independently with no row written (review P1-1 changed how a test may
 * reach a bound: the enforced numbers now come from the verified record, so a test seeds the *counters*
 * — the mutable half — instead of shrinking a quota the writer would never produce).
 */
describe('Board quota and rate admission', () => {
  let db: OrchestrationDb | undefined

  afterEach(() => {
    db?.close()
    db = undefined
  })

  function open(): OrchestrationDb {
    db = openMemoryBoardDatabase()
    return db
  }

  it('refuses a post at maxPosts and writes nothing', () => {
    const database = open()
    const runId = createBoardTestRun(database, {
      counters: { post_count: FROZEN_BOARD_LIMITS.maxPosts, next_post_seq: 9_000 }
    }).runId
    const author = addAuthor(database, runId)

    expect(
      refusalOf(() =>
        appendBoardPost(database, { runId, author, title: 'one too many', body: 'b' })
      )
    ).toMatchObject({
      code: 'board_quota_exceeded',
      data: {
        runId,
        bound: 'maxPosts',
        limit: FROZEN_BOARD_LIMITS.maxPosts,
        used: FROZEN_BOARD_LIMITS.maxPosts,
        requested: FROZEN_BOARD_LIMITS.maxPosts + 1
      }
    })
    expect(boardRowCounts(database, runId).posts).toBe(0)
    expect(readBoardRow(database, runId)).toMatchObject({
      next_post_seq: 9_000,
      post_count: FROZEN_BOARD_LIMITS.maxPosts
    })
  })

  it('refuses a post that would pass maxBodyBytesTotal', () => {
    const database = open()
    const used = FROZEN_BOARD_LIMITS.maxBodyBytesTotal - 5
    const runId = createBoardTestRun(database, { counters: { body_bytes_total: used } }).runId
    const author = addAuthor(database, runId)

    expect(
      refusalOf(() =>
        appendBoardPost(database, { runId, author, title: 'one', body: '0123456789' })
      )
    ).toMatchObject({
      code: 'board_quota_exceeded',
      data: {
        bound: 'maxBodyBytesTotal',
        limit: FROZEN_BOARD_LIMITS.maxBodyBytesTotal,
        used,
        requested: used + 10
      }
    })
    expect(boardRowCounts(database, runId).posts).toBe(0)
    expect(readBoardRow(database, runId).body_bytes_total).toBe(used)
  })

  it('bounds the title by UTF-8 bytes and refuses an empty one as an invalid argument', () => {
    const database = open()
    const runId = createBoardTestRun(database).runId
    const author = addAuthor(database, runId)
    const limit = FROZEN_BOARD_LIMITS.titleMaxBytes

    expect(
      refusalOf(() =>
        appendBoardPost(database, { runId, author, title: 'x'.repeat(limit + 1), body: 'b' })
      )
    ).toMatchObject({ code: 'board_quota_exceeded', data: { bound: 'titleMaxBytes', limit } })
    // Bytes, not characters: a third of the character limit in CJK already exceeds it.
    expect(
      refusalOf(() =>
        appendBoardPost(database, { runId, author, title: '中'.repeat(limit / 2 + 1), body: 'b' })
      )
    ).toMatchObject({ code: 'board_quota_exceeded', data: { bound: 'titleMaxBytes' } })
    expect(
      refusalOf(() => appendBoardPost(database, { runId, author, title: '   ', body: 'b' }))
    ).toMatchObject({ code: 'invalid_argument' })
    expect(boardRowCounts(database, runId).posts).toBe(0)
    expect(
      appendBoardPost(database, { runId, author, title: '中'.repeat(50), body: 'b' }).post.title
    ).toHaveLength(50)
  })

  it('bounds the body by bytes and refuses an empty one', () => {
    const database = open()
    const runId = createBoardTestRun(database).runId
    const author = addAuthor(database, runId)
    const limit = FROZEN_BOARD_LIMITS.bodyMaxBytes

    expect(
      refusalOf(() =>
        appendBoardPost(database, { runId, author, title: 't', body: 'x'.repeat(limit + 1) })
      )
    ).toMatchObject({
      code: 'board_quota_exceeded',
      data: { bound: 'bodyMaxBytes', limit, requested: limit + 1 }
    })
    expect(
      refusalOf(() => appendBoardPost(database, { runId, author, title: 't', body: '' }))
    ).toMatchObject({ code: 'invalid_argument' })
    expect(boardRowCounts(database, runId).posts).toBe(0)
  })

  it('bounds tag count and tag size, and refuses duplicates instead of deduplicating', () => {
    const database = open()
    const runId = createBoardTestRun(database).runId
    const author = addAuthor(database, runId)
    const tags = (count: number): string[] => Array.from({ length: count }, (_, i) => `t${i}`)

    expect(
      refusalOf(() =>
        appendBoardPost(database, {
          runId,
          author,
          title: 't',
          body: 'b',
          tags: tags(FROZEN_BOARD_LIMITS.maxTags + 1)
        })
      )
    ).toMatchObject({
      code: 'board_quota_exceeded',
      data: { bound: 'maxTags', limit: FROZEN_BOARD_LIMITS.maxTags }
    })
    expect(
      refusalOf(() =>
        appendBoardPost(database, {
          runId,
          author,
          title: 't',
          body: 'b',
          tags: ['x'.repeat(FROZEN_BOARD_LIMITS.tagMaxBytes + 1)]
        })
      )
    ).toMatchObject({ code: 'board_quota_exceeded', data: { bound: 'tagMaxBytes' } })
    expect(
      refusalOf(() =>
        appendBoardPost(database, { runId, author, title: 't', body: 'b', tags: ['a', 'a'] })
      )
    ).toMatchObject({ code: 'invalid_argument' })
    expect(
      refusalOf(() =>
        appendBoardPost(database, { runId, author, title: 't', body: 'b', tags: [''] })
      )
    ).toMatchObject({ code: 'invalid_argument' })
    expect(boardRowCounts(database, runId).posts).toBe(0)
  })

  it('refuses access row count, per-row metadata size and total access bytes independently', () => {
    const database = open()
    const rowsRun = createBoardTestRun(database, {
      objective: 'rows',
      counters: { access_count: FROZEN_BOARD_LIMITS.maxAccessRows }
    }).runId
    const totalBytesRun = createBoardTestRun(database, {
      objective: 'total bytes',
      counters: { access_bytes_total: FROZEN_BOARD_LIMITS.maxAccessBytes - 10 },
      handle: 'term_total',
      paneKey: 'tab_total:leaf_total'
    }).runId
    const rowBytesRun = createBoardTestRun(database, {
      objective: 'row bytes',
      handle: 'term_row',
      paneKey: 'tab_row:leaf_row'
    }).runId

    expect(
      refusalOf(() =>
        appendBoardAccess(database, listAccess(rowsRun, addAuthor(database, rowsRun)))
      )
    ).toMatchObject({
      code: 'board_quota_exceeded',
      data: {
        bound: 'maxAccessRows',
        limit: FROZEN_BOARD_LIMITS.maxAccessRows,
        requested: FROZEN_BOARD_LIMITS.maxAccessRows + 1
      }
    })
    expect(boardRowCounts(database, rowsRun).accesses).toBe(0)

    expect(
      refusalOf(() =>
        appendBoardAccess(database, listAccess(totalBytesRun, addAuthor(database, totalBytesRun)))
      )
    ).toMatchObject({ code: 'board_quota_exceeded', data: { bound: 'maxAccessBytes' } })
    expect(boardRowCounts(database, totalBytesRun).accesses).toBe(0)

    // One row whose stored metadata (query + ids + descriptor + receipt) passes a 16 KiB row bound.
    expect(
      refusalOf(() =>
        appendBoardAccess(
          database,
          listAccess(rowBytesRun, addAuthor(database, rowBytesRun), manyIds(1_400))
        )
      )
    ).toMatchObject({
      code: 'board_quota_exceeded',
      data: { bound: 'maxAccessRowBytes', limit: FROZEN_BOARD_LIMITS.maxAccessRowBytes }
    })
    expect(boardRowCounts(database, rowBytesRun).accesses).toBe(0)
    expect(readBoardRow(database, rowBytesRun).access_bytes_total).toBe(0)
  })

  it('accounts access bytes by the stored descriptor plus both receipt halves, never the bodies', () => {
    const database = open()
    const runId = createBoardTestRun(database).runId
    const reader = addAuthor(database, runId, 'ctx_reader')
    const input = { ...listAccess(runId, reader, ['bpost_a', 'bpost_b']), receiptBytes: 512 }
    let receipt: BoardMutationReceipt | undefined
    const appended = appendBoardAccess(database, input, (recorded) => {
      receipt = recorded
    })

    const expected = expectedStoredBytes(input, receipt)
    expect(readBoardRow(database, runId).access_bytes_total).toBe(expected)
    // The receipt half is in the budget: without it the total would be 512 bytes lower.
    expect(expected).toBeGreaterThan(512)
    expect(readBoardRow(database, runId).access_bytes_total).toBeLessThan(
      FROZEN_BOARD_LIMITS.maxAccessRowBytes
    )
    expect(appended.access.responseBytes).toBe(1024)

    expect(
      refusalOf(() => appendBoardAccess(database, { ...input, receiptBytes: -1 }))
    ).toMatchObject({ code: 'invalid_argument' })
  })

  it('refuses the eleventh post in the window, counting only the rows inside it', () => {
    const database = open()
    const runId = createBoardTestRun(database).runId
    const author = addAuthor(database, runId)
    for (let index = 1; index <= 10; index += 1) {
      appendBoardPost(database, { runId, author, title: `post ${index}`, body: 'b' })
    }
    // One row from before the window: it must not count (this is what makes the window rolling).
    seedBoardPosts(database, runId, 1, {
      dispatchId: author.dispatchId,
      createdAt: "datetime('now', '-61 seconds')"
    })
    const seeded = boardRowCounts(database, runId).posts

    for (const attempt of ['eleventh', 'twelfth']) {
      const refusal = refusalOf(() =>
        appendBoardPost(database, { runId, author, title: attempt, body: 'b' })
      )
      expect(refusal).toMatchObject({
        code: 'board_rate_limited',
        data: {
          runId,
          bound: 'posts',
          limit: FROZEN_BOARD_LIMITS.maxPostsPerWorkerPerWindow,
          used: 10,
          windowSeconds: FROZEN_BOARD_LIMITS.rateWindowSeconds,
          dispatchId: author.dispatchId
        }
      })
      const data = refusal.data as { retryAt: string }
      expect(data.retryAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/)
    }
    expect(boardRowCounts(database, runId).posts).toBe(seeded)

    // Ten rows, all outside the window: the next append is admitted, so the window really rolls.
    const rolledRun = createBoardTestRun(database, {
      objective: 'rolled',
      handle: 'term_rolled',
      paneKey: 'tab_rolled:leaf_rolled'
    }).runId
    const rolledAuthor = addAuthor(database, rolledRun)
    seedBoardPosts(database, rolledRun, 10, {
      dispatchId: rolledAuthor.dispatchId,
      createdAt: "datetime('now', '-61 seconds')"
    })
    expect(
      appendBoardPost(database, {
        runId: rolledRun,
        author: rolledAuthor,
        title: 'fresh',
        body: 'b'
      }).post.seq
    ).toBe(11)
  })

  it('refuses the 121st access in the window, counting only the rows inside it', () => {
    const database = open()
    const runId = createBoardTestRun(database).runId
    const reader = addAuthor(database, runId, 'ctx_reader')
    const input = listAccess(runId, reader, ['bpost_a'])
    for (let index = 1; index <= FROZEN_BOARD_LIMITS.maxAccessesPerWorkerPerWindow; index += 1) {
      appendBoardAccess(database, input)
    }
    seedBoardAccesses(database, runId, 1, {
      readerDispatchId: reader.dispatchId,
      createdAt: "datetime('now', '-61 seconds')"
    })
    const seeded = boardRowCounts(database, runId).accesses

    expect(refusalOf(() => appendBoardAccess(database, input))).toMatchObject({
      code: 'board_rate_limited',
      data: {
        runId,
        bound: 'accesses',
        limit: FROZEN_BOARD_LIMITS.maxAccessesPerWorkerPerWindow,
        used: FROZEN_BOARD_LIMITS.maxAccessesPerWorkerPerWindow,
        windowSeconds: FROZEN_BOARD_LIMITS.rateWindowSeconds
      }
    })
    expect(boardRowCounts(database, runId).accesses).toBe(seeded)

    const rolledRun = createBoardTestRun(database, {
      objective: 'rolled accesses',
      handle: 'term_rolled',
      paneKey: 'tab_rolled:leaf_rolled'
    }).runId
    const rolledReader = addAuthor(database, rolledRun, 'ctx_rolled_reader')
    seedBoardAccesses(database, rolledRun, FROZEN_BOARD_LIMITS.maxAccessesPerWorkerPerWindow, {
      readerDispatchId: rolledReader.dispatchId,
      createdAt: "datetime('now', '-61 seconds')"
    })
    expect(appendBoardAccess(database, listAccess(rolledRun, rolledReader)).access.seq).toBe(
      FROZEN_BOARD_LIMITS.maxAccessesPerWorkerPerWindow + 1
    )
  })

  it('does not consume quota or a second access row on replay', () => {
    const database = open()
    const runId = createBoardTestRun(database).runId
    const author = addAuthor(database, runId)
    const post = appendBoardPost(database, { runId, author, title: 'replayed', body: 'b' })
    const appended = appendBoardAccess(database, listAccess(runId, author, [post.post.postId]))
    const before = readBoardRow(database, runId)

    const replay = replayBoardAccess(database, {
      runId,
      accessId: appended.access.accessId,
      readerDispatchId: author.dispatchId
    })
    expect(replay.operation).toBe('list')

    expect(readBoardRow(database, runId)).toMatchObject({
      access_count: before.access_count,
      access_bytes_total: before.access_bytes_total,
      next_access_seq: before.next_access_seq,
      revision: before.revision
    })
    expect(boardRowCounts(database, runId).accesses).toBe(1)
  })

  it('refuses a replay for a revoked reader even though the descriptor is intact', () => {
    const database = open()
    const runId = createBoardTestRun(database).runId
    const reader = addAuthor(database, runId, 'ctx_reader')
    const appended = appendBoardAccess(database, listAccess(runId, reader))

    database.db
      .prepare(
        `INSERT INTO orchestration_board_member_revocations (
           run_id, dispatch_id, revoked_at, authority_json, reason
         ) VALUES (?, ?, datetime('now'), '{}', 'cut')`
      )
      .run(runId, reader.dispatchId)

    expect(
      refusalOf(() =>
        replayBoardAccess(database, {
          runId,
          accessId: appended.access.accessId,
          readerDispatchId: reader.dispatchId
        })
      )
    ).toMatchObject({ code: 'board_member_revoked', data: { dispatchId: reader.dispatchId } })
    expect(boardRowCounts(database, runId).accesses).toBe(1)
  })
})

/** A dispatch of this Run under a Run-scoped id, so one test may hold several Runs. */
function addAuthor(
  db: OrchestrationDb,
  runId: string,
  dispatchId = `ctx_author_${runId}`
): BoardAuthor {
  addBoardDispatch(db, runId, dispatchId)
  return { dispatchId, terminalId: `term_${dispatchId}` }
}

function listAccess(
  runId: string,
  reader: BoardAuthor,
  returnedIds: string[] = []
): BoardAccessAppendInput {
  return {
    runId,
    reader,
    operation: 'list',
    query: { since: 0, limit: 50, tag: null, author: null },
    returnedIds,
    responseDescriptor: {
      schemaVersion: 1,
      kind: 'list',
      filters: { tag: null, author: null },
      since: 0,
      limit: 50,
      nextSince: returnedIds.length,
      hasMore: false,
      highWater: returnedIds.length
    },
    responseBytes: 1024,
    receiptBytes: 0
  }
}

/** Exactly what the store counts: descriptor JSON + the receipt it handed the recorder + the caller half. */
function expectedStoredBytes(
  input: BoardAccessAppendInput,
  receipt: BoardMutationReceipt | undefined
): number {
  return (
    Buffer.byteLength(JSON.stringify(input.query), 'utf8') +
    Buffer.byteLength(JSON.stringify(input.returnedIds), 'utf8') +
    Buffer.byteLength(JSON.stringify(input.responseDescriptor), 'utf8') +
    Buffer.byteLength(JSON.stringify(receipt), 'utf8') +
    (input.receiptBytes ?? 0)
  )
}

function manyIds(count: number): string[] {
  return Array.from({ length: count }, (_, index) => `bpost_${String(index).padStart(4, '0')}`)
}
