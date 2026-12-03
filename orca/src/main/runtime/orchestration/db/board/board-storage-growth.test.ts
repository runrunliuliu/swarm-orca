import { afterEach, describe, expect, it } from 'vitest'
import type { OrchestrationDb } from '../orchestration-db'
import type { BoardMutationReceipt } from './board-types'
import { appendBoardAccess, appendBoardPost, boardCounts } from './board-store'
import {
  addBoardDispatch,
  createBoardTestRun,
  openMemoryBoardDatabase,
  readBoardRow,
  FROZEN_BOARD_LIMITS
} from './board-test-fixture'

const POST_COUNT = 200
// Ten posts per Dispatch is the §5.6 window bound, so a 200-post board needs twenty authors.
const POSTS_PER_AUTHOR = FROZEN_BOARD_LIMITS.maxPostsPerWorkerPerWindow
const BODY_FILLER = 'x'.repeat(1_000)

describe('Board storage growth (§5.6 / §3.3)', () => {
  let db: OrchestrationDb | undefined

  afterEach(() => {
    db?.close()
    db = undefined
  })

  it('grows access storage by the stored references, not by reads times body size', () => {
    db = openMemoryBoardDatabase()
    const database = db
    const runId = createBoardTestRun(database).runId

    const postIds: string[] = []
    let expectedBodyBytes = 0
    for (let index = 0; index < POST_COUNT; index += 1) {
      const authorIndex = Math.floor(index / POSTS_PER_AUTHOR)
      const author = {
        dispatchId: `ctx_author_${authorIndex}`,
        terminalId: `term_author_${authorIndex}`
      }
      if (index % POSTS_PER_AUTHOR === 0) {
        addBoardDispatch(database, runId, author.dispatchId)
      }
      const body = `BODY-MARKER-${index}-${BODY_FILLER}`
      expectedBodyBytes += Buffer.byteLength(body, 'utf8')
      postIds.push(
        appendBoardPost(database, {
          runId,
          author,
          title: `post ${index}`,
          body
        }).post.postId
      )
    }
    expect(postIds).toHaveLength(POST_COUNT)

    const bodyBytes = readBoardRow(database, runId).body_bytes_total
    expect(bodyBytes).toBe(expectedBodyBytes)

    const reader = { dispatchId: 'ctx_reader', terminalId: 'term_reader' }
    addBoardDispatch(database, runId, reader.dispatchId)
    const query = { since: 0, limit: 200, tag: null, author: null }
    const responseDescriptor = {
      schemaVersion: 1 as const,
      kind: 'list' as const,
      filters: { tag: null, author: null },
      since: 0,
      limit: 200,
      nextSince: POST_COUNT,
      hasMore: false,
      highWater: POST_COUNT
    }
    let receipt: BoardMutationReceipt | undefined
    const first = appendBoardAccess(
      database,
      {
        runId,
        reader,
        operation: 'list',
        query,
        returnedIds: postIds,
        responseDescriptor,
        // The response the server prepared is the sum of the bodies; it is recorded, not stored.
        responseBytes: bodyBytes,
        receiptBytes: 0
      },
      (recorded) => {
        receipt = recorded
      }
    )

    // Stored footprint: the three descriptor JSONs plus the receipt the audit trail persists (§5.3, P3-8).
    const bytesPerAccessRow =
      Buffer.byteLength(JSON.stringify(query), 'utf8') +
      Buffer.byteLength(JSON.stringify(postIds), 'utf8') +
      Buffer.byteLength(JSON.stringify(responseDescriptor), 'utf8') +
      Buffer.byteLength(JSON.stringify(receipt), 'utf8')
    expect(bytesPerAccessRow).toBeLessThan(FROZEN_BOARD_LIMITS.maxAccessRowBytes)
    expect(readBoardRow(database, runId).access_bytes_total).toBe(bytesPerAccessRow)
    expect(first.access.responseBytes).toBe(bodyBytes)

    // The first read cost reference-size storage even though it returned every body.
    const readsTimesBody = bodyBytes
    expect(readBoardRow(database, runId).access_bytes_total).toBeLessThan(readsTimesBody / 20)

    // A second audit row over the same 200 references grows storage by one more reference set.
    const before = readBoardRow(database, runId).access_bytes_total
    appendBoardAccess(database, {
      runId,
      reader,
      operation: 'list',
      query,
      returnedIds: postIds,
      responseDescriptor,
      responseBytes: bodyBytes,
      receiptBytes: 0
    })
    const after = readBoardRow(database, runId).access_bytes_total
    expect(after - before).toBe(bytesPerAccessRow)
    expect(after - before).toBeLessThanOrEqual(FROZEN_BOARD_LIMITS.maxAccessRowBytes)
    expect(after).toBeLessThan((2 * readsTimesBody) / 20)
  })

  it('stores no post body in an access row and bounds each row by maxAccessRowBytes', () => {
    db = openMemoryBoardDatabase()
    const database = db
    const runId = createBoardTestRun(database).runId
    addBoardDispatch(database, runId, 'ctx_author')
    addBoardDispatch(database, runId, 'ctx_reader')
    const post = appendBoardPost(database, {
      runId,
      author: { dispatchId: 'ctx_author', terminalId: 'term_author' },
      title: 'one body',
      body: `BODY-MARKER-UNIQUE-${BODY_FILLER}`
    })

    let receipt: BoardMutationReceipt | undefined
    appendBoardAccess(
      database,
      {
        runId,
        reader: { dispatchId: 'ctx_reader', terminalId: 'term_reader' },
        operation: 'read',
        query: { postId: post.post.postId },
        returnedIds: [post.post.postId],
        responseDescriptor: { schemaVersion: 1, kind: 'read', postId: post.post.postId },
        responseBytes: post.post.bodyBytes,
        receiptBytes: 0
      },
      (recorded) => {
        receipt = recorded
      }
    )

    const rows = database.db
      .prepare(
        `SELECT query_json, returned_ids_json, response_descriptor_json, response_bytes
         FROM orchestration_board_accesses WHERE run_id = ?`
      )
      .all(runId) as {
      query_json: string
      returned_ids_json: string
      response_descriptor_json: string
      response_bytes: number
    }[]
    expect(rows).toHaveLength(1)
    const [row] = rows
    for (const stored of [row.query_json, row.returned_ids_json, row.response_descriptor_json]) {
      expect(stored).not.toContain('BODY-MARKER')
      expect(stored).not.toContain(BODY_FILLER.slice(0, 100))
    }
    expect(row.response_bytes).toBe(post.post.bodyBytes)

    const rowBytes =
      Buffer.byteLength(row.query_json, 'utf8') +
      Buffer.byteLength(row.returned_ids_json, 'utf8') +
      Buffer.byteLength(row.response_descriptor_json, 'utf8') +
      Buffer.byteLength(JSON.stringify(receipt), 'utf8')
    expect(rowBytes).toBeLessThanOrEqual(FROZEN_BOARD_LIMITS.maxAccessRowBytes)

    // The bodies exist once: in the posts table, and only there.
    expect(boardCounts(database, runId)).toMatchObject({
      postCount: 1,
      bodyBytesTotal: post.post.bodyBytes,
      accessCount: 1,
      accessBytesTotal: rowBytes
    })
  })
})
