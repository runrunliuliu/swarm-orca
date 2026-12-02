import { afterEach, describe, expect, it } from 'vitest'
import type { OrchestrationDb } from '../orchestration-db'
import { appendBoardAccess, appendBoardPost, replayBoardAccess } from './board-store'
import type { BoardAccessAppendInput } from './board-store'
import {
  boardRowCounts,
  createBoardTestRun,
  openMemoryBoardDatabase,
  readBoardRow,
  refusalOf
} from './board-test-fixture'

const author = { dispatchId: 'ctx_author', terminalId: 'term_author' }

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

  it('refuses the 4097th post on maxPosts and writes nothing', () => {
    const database = open()
    const runId = createBoardTestRun(database, { limits: { maxPosts: 2 } }).runId
    appendBoardPost(database, { runId, author, title: 'one', body: 'b' })
    appendBoardPost(database, { runId, author, title: 'two', body: 'b' })

    const refusal = refusalOf(() =>
      appendBoardPost(database, { runId, author, title: 'three', body: 'b' })
    )
    expect(refusal).toMatchObject({
      code: 'board_quota_exceeded',
      data: { runId, bound: 'maxPosts', limit: 2, used: 2, requested: 3 }
    })
    expect(boardRowCounts(database, runId).posts).toBe(2)
    expect(readBoardRow(database, runId)).toMatchObject({ post_count: 2, next_post_seq: 2 })
  })

  it('refuses a post that would pass maxBodyBytesTotal', () => {
    const database = open()
    const runId = createBoardTestRun(database, { limits: { maxBodyBytesTotal: 10 } }).runId
    appendBoardPost(database, { runId, author, title: 'one', body: '0123456789' })

    expect(
      refusalOf(() => appendBoardPost(database, { runId, author, title: 'two', body: 'x' }))
    ).toMatchObject({
      code: 'board_quota_exceeded',
      data: { bound: 'maxBodyBytesTotal', limit: 10, used: 10, requested: 11 }
    })
    expect(boardRowCounts(database, runId).posts).toBe(1)
    expect(readBoardRow(database, runId).body_bytes_total).toBe(10)
  })

  it('bounds the title by UTF-8 bytes and refuses an empty one as an invalid argument', () => {
    const database = open()
    const runId = createBoardTestRun(database, { limits: { titleMaxBytes: 6 } }).runId

    expect(
      refusalOf(() => appendBoardPost(database, { runId, author, title: 'abcdefg', body: 'b' }))
    ).toMatchObject({ code: 'board_quota_exceeded', data: { bound: 'titleMaxBytes', limit: 6 } })
    // Bytes, not characters: three two-byte characters already exceed six bytes.
    expect(
      refusalOf(() => appendBoardPost(database, { runId, author, title: '中文中', body: 'b' }))
    ).toMatchObject({ code: 'board_quota_exceeded', data: { bound: 'titleMaxBytes' } })
    expect(
      refusalOf(() => appendBoardPost(database, { runId, author, title: '   ', body: 'b' }))
    ).toMatchObject({
      code: 'invalid_argument'
    })
    expect(boardRowCounts(database, runId).posts).toBe(0)
    expect(appendBoardPost(database, { runId, author, title: '中文', body: 'b' }).post.title).toBe(
      '中文'
    )
  })

  it('bounds the body by bytes and refuses an empty one', () => {
    const database = open()
    const runId = createBoardTestRun(database, { limits: { bodyMaxBytes: 8 } }).runId

    expect(
      refusalOf(() => appendBoardPost(database, { runId, author, title: 't', body: '012345678' }))
    ).toMatchObject({
      code: 'board_quota_exceeded',
      data: { bound: 'bodyMaxBytes', limit: 8, requested: 9 }
    })
    expect(
      refusalOf(() => appendBoardPost(database, { runId, author, title: 't', body: '' }))
    ).toMatchObject({
      code: 'invalid_argument'
    })
    expect(boardRowCounts(database, runId).posts).toBe(0)
  })

  it('bounds tag count and tag size, and refuses duplicates instead of deduplicating', () => {
    const database = open()
    const runId = createBoardTestRun(database, {
      limits: { maxTags: 2, tagMaxBytes: 4 }
    }).runId

    expect(
      refusalOf(() =>
        appendBoardPost(database, { runId, author, title: 't', body: 'b', tags: ['a', 'b', 'c'] })
      )
    ).toMatchObject({ code: 'board_quota_exceeded', data: { bound: 'maxTags', limit: 2 } })
    expect(
      refusalOf(() =>
        appendBoardPost(database, { runId, author, title: 't', body: 'b', tags: ['abcde'] })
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
      limits: { maxAccessRows: 1 }
    }).runId
    const rowBytesRun = createBoardTestRun(database, {
      objective: 'row bytes',
      limits: { maxAccessRowBytes: 120 }
    }).runId
    const totalBytesRun = createBoardTestRun(database, {
      objective: 'total bytes',
      limits: { maxAccessBytes: 400 }
    }).runId

    appendBoardAccess(database, listAccess(rowsRun, ['bpost_a']))
    expect(
      refusalOf(() => appendBoardAccess(database, listAccess(rowsRun, ['bpost_b'])))
    ).toMatchObject({
      code: 'board_quota_exceeded',
      data: { bound: 'maxAccessRows', limit: 1, used: 1, requested: 2 }
    })
    expect(boardRowCounts(database, rowsRun).accesses).toBe(1)

    const oversized = refusalOf(() =>
      appendBoardAccess(database, listAccess(rowBytesRun, manyIds(20)))
    )
    expect(oversized).toMatchObject({
      code: 'board_quota_exceeded',
      data: { bound: 'maxAccessRowBytes', limit: 120 }
    })
    expect(boardRowCounts(database, rowBytesRun).accesses).toBe(0)

    // Two ~193-byte descriptors fit 400 bytes; the third does not, even though each row is legal.
    const second = listAccess(totalBytesRun, ['bpost_a'])
    appendBoardAccess(database, second)
    appendBoardAccess(database, second)
    const used = readBoardRow(database, totalBytesRun).access_bytes_total
    expect(refusalOf(() => appendBoardAccess(database, second))).toMatchObject({
      code: 'board_quota_exceeded',
      data: { bound: 'maxAccessBytes', limit: 400, used }
    })
    expect(boardRowCounts(database, totalBytesRun).accesses).toBe(2)
  })

  it('accounts access bytes by the stored descriptor, not by the returned bodies', () => {
    const database = open()
    const runId = createBoardTestRun(database).runId
    const input = listAccess(runId, ['bpost_a', 'bpost_b'])
    const appended = appendBoardAccess(database, input)

    const expected =
      Buffer.byteLength(JSON.stringify(input.query), 'utf8') +
      Buffer.byteLength(JSON.stringify(input.returnedIds), 'utf8') +
      Buffer.byteLength(JSON.stringify(input.responseDescriptor), 'utf8')
    expect(readBoardRow(database, runId).access_bytes_total).toBe(expected)

    // A large declared response size is recorded as a fact and never added to stored bytes.
    const withResponse = listAccess(runId, ['bpost_c'])
    appendBoardAccess(database, { ...withResponse, responseBytes: 1_000_000 })
    expect(readBoardRow(database, runId).access_bytes_total).toBe(
      expected +
        Buffer.byteLength(JSON.stringify(withResponse.query), 'utf8') +
        Buffer.byteLength(JSON.stringify(withResponse.returnedIds), 'utf8') +
        Buffer.byteLength(JSON.stringify(withResponse.responseDescriptor), 'utf8')
    )
    expect(appended.access.responseBytes).toBe(1024)
  })

  it('rate-limits the 11th post in the 60 second window and reports retryAt', () => {
    const database = open()
    const runId = createBoardTestRun(database).runId
    for (let index = 1; index <= 10; index += 1) {
      appendBoardPost(database, { runId, author, title: `post ${index}`, body: 'b' })
    }

    const refusal = refusalOf(() =>
      appendBoardPost(database, { runId, author, title: 'eleventh', body: 'b' })
    )
    expect(refusal).toMatchObject({
      code: 'board_rate_limited',
      data: {
        runId,
        bound: 'posts',
        limit: 10,
        used: 10,
        windowSeconds: 60,
        dispatchId: 'ctx_author'
      }
    })
    const data = refusal.data as { retryAt: string }
    expect(data.retryAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/)
    expect(Number.isNaN(Date.parse(data.retryAt))).toBe(false)

    expect(boardRowCounts(database, runId).posts).toBe(10)
    expect(readBoardRow(database, runId)).toMatchObject({ post_count: 10, revision: 10 })

    // The window is per Dispatch: a second member is not affected by the first one's window.
    appendBoardPost(database, {
      runId,
      author: { dispatchId: 'ctx_second', terminalId: 'term_second' },
      title: 'other worker',
      body: 'b'
    })
    expect(boardRowCounts(database, runId).posts).toBe(11)
  })

  it('rate-limits the 121st list/read access in the window', () => {
    const database = open()
    const runId = createBoardTestRun(database).runId
    const input = listAccess(runId, ['bpost_a'])
    for (let index = 1; index <= 120; index += 1) {
      appendBoardAccess(database, input)
    }

    expect(refusalOf(() => appendBoardAccess(database, input))).toMatchObject({
      code: 'board_rate_limited',
      data: { runId, bound: 'accesses', limit: 120, used: 120, windowSeconds: 60 }
    })
    expect(boardRowCounts(database, runId).accesses).toBe(120)
    expect(readBoardRow(database, runId)).toMatchObject({ access_count: 120, next_access_seq: 120 })
  })

  it('does not consume quota or a second access row on replay', () => {
    const database = open()
    const runId = createBoardTestRun(database).runId
    const post = appendBoardPost(database, { runId, author, title: 'replayed', body: 'b' })
    const appended = appendBoardAccess(database, listAccess(runId, [post.post.postId]))
    const before = readBoardRow(database, runId)

    const replay = replayBoardAccess(database, { runId, accessId: appended.access.accessId })
    expect(replay.operation).toBe('list')

    expect(readBoardRow(database, runId)).toMatchObject({
      access_count: before.access_count,
      access_bytes_total: before.access_bytes_total,
      next_access_seq: before.next_access_seq,
      revision: before.revision
    })
    expect(boardRowCounts(database, runId).accesses).toBe(1)
  })
})

function listAccess(runId: string, returnedIds: string[]): BoardAccessAppendInput {
  return {
    runId,
    reader: { dispatchId: 'ctx_reader', terminalId: 'term_reader' },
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
    responseBytes: 1024
  }
}

function manyIds(count: number): string[] {
  return Array.from({ length: count }, (_, index) => `bpost_${String(index).padStart(4, '0')}`)
}
