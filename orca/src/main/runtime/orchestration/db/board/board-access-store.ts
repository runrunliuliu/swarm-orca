// Access append (the audit mutation behind boardList/boardRead), the stored descriptor reader, and the
// §5.3 replay that rebuilds a response from immutable rows instead of re-running the query.
import { assertBoardEnabled } from './board-admin-state'
import {
  enforceAccessQuota,
  enforceWorkerRate,
  invalidArgument,
  requireMemberNotRevoked,
  requireOpen,
  requireReturnedIds
} from './board-admission'
import {
  ACCESS_COLUMN_LIST,
  POST_COLUMN_LIST,
  postDetailOf,
  postMetadataOf,
  utf8Bytes
} from './board-rows'
import { exposeAccessRow } from './board-rows'
import { boardRefusal } from './board-types'
import type {
  BoardAccessAppendResult,
  BoardAccessDescriptor,
  BoardAccessOperation,
  BoardAccessQuery,
  BoardAccessReplay,
  BoardAccessResponseDescriptor,
  BoardAccessRow,
  BoardAuthor,
  BoardDatabase,
  BoardListResponseDescriptor,
  BoardPostRow,
  BoardReadResponseDescriptor,
  BoardReceiptRecorder
} from './board-types'
import { generateId } from '../generated-id'
import {
  beginLifecycleWriteTransaction,
  commitLifecycleWriteTransaction,
  rollbackLifecycleWriteTransaction
} from '../lifecycle-transition'
import { exposeUtcTimestamp } from '../utc-timestamp'

export type BoardAccessAppendInput = {
  runId: string
  reader: BoardAuthor
  operation: BoardAccessOperation
  query: BoardAccessQuery
  returnedIds: string[]
  responseDescriptor: BoardAccessResponseDescriptor
  /** Size of the response the caller prepared; stored as a fact, never as content. */
  responseBytes: number
}

/**
 * Append one immutable access row: the audit record of a list/read, never the returned bodies.
 *
 * `rowBytes` (the serialized query + returned ids + response descriptor) is what the three access
 * bounds measure, so `maxAccessRowBytes` bounds one audit row and `maxAccessBytes` bounds the Run's
 * whole audit storage — independently of how much content the reads returned.
 */
export function appendBoardAccess(
  db: BoardDatabase,
  input: BoardAccessAppendInput,
  recordReceipt?: BoardReceiptRecorder
): BoardAccessAppendResult {
  assertBoardEnabled(db, input.runId)
  requireReturnedIds(input.returnedIds)
  if (!Number.isSafeInteger(input.responseBytes) || input.responseBytes < 0) {
    throw invalidArgument('responseBytes must be a non-negative integer')
  }
  const queryJson = JSON.stringify(input.query)
  const returnedIdsJson = JSON.stringify(input.returnedIds)
  const descriptorJson = JSON.stringify(input.responseDescriptor)
  const rowBytes = utf8Bytes(queryJson) + utf8Bytes(returnedIdsJson) + utf8Bytes(descriptorJson)
  const accessId = generateId('bacc')

  const transaction = beginLifecycleWriteTransaction(db.db, 'board_append_access')
  try {
    const state = assertBoardEnabled(db, input.runId)
    requireOpen(state, input.runId)
    requireMemberNotRevoked(db, input.runId, input.reader.dispatchId)
    enforceAccessQuota(state, rowBytes)
    enforceWorkerRate(db, state, input.reader.dispatchId, 'accesses')
    const seq = state.board.next_access_seq + 1
    db.db
      .prepare(
        `INSERT INTO orchestration_board_accesses (
           access_id, run_id, seq, reader_dispatch_id, reader_terminal_id, operation,
           query_json, returned_ids_json, response_descriptor_json, response_bytes, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`
      )
      .run(
        accessId,
        input.runId,
        seq,
        input.reader.dispatchId,
        input.reader.terminalId,
        input.operation,
        queryJson,
        returnedIdsJson,
        descriptorJson,
        input.responseBytes
      )
    const revision = state.board.revision + 1
    db.db
      .prepare(
        `UPDATE orchestration_boards
         SET next_access_seq = ?, access_count = access_count + 1,
             access_bytes_total = access_bytes_total + ?, revision = ?
         WHERE run_id = ?`
      )
      .run(seq, rowBytes, revision, input.runId)
    const createdAt = (
      db.db
        .prepare('SELECT created_at FROM orchestration_board_accesses WHERE access_id = ?')
        .get(accessId) as { created_at: string }
    ).created_at
    recordReceipt?.({
      kind: 'access',
      runId: input.runId,
      revision,
      accessId,
      accessSeq: seq,
      operation: input.operation
    })
    commitLifecycleWriteTransaction(db.db, transaction)
    return {
      access: {
        accessId,
        runId: input.runId,
        seq,
        readerDispatchId: input.reader.dispatchId,
        readerTerminalId: input.reader.terminalId,
        operation: input.operation,
        query: input.query,
        returnedIds: input.returnedIds,
        responseDescriptor: input.responseDescriptor,
        responseBytes: input.responseBytes,
        createdAt: exposeUtcTimestamp(createdAt) ?? createdAt
      },
      revision,
      accessCount: state.board.access_count + 1
    }
  } catch (error) {
    rollbackLifecycleWriteTransaction(db.db, transaction)
    throw error
  }
}

/**
 * One stored access descriptor (the replay input).
 *
 * A missing row and a row of another Run are the same refusal (`board_replay_unavailable`): a replay
 * must fail explicitly instead of re-running the query, and the two cases must not be distinguishable
 * (that would be an existence oracle over other Runs).
 */
export function getBoardAccess(
  db: BoardDatabase,
  runId: string,
  accessId: string
): BoardAccessDescriptor {
  const row = db.db
    .prepare(`SELECT ${ACCESS_COLUMN_LIST} FROM orchestration_board_accesses WHERE access_id = ?`)
    .get(accessId) as BoardAccessRow | undefined
  if (!row || row.run_id !== runId) {
    throw boardRefusal(
      'board_replay_unavailable',
      `No Board access descriptor ${accessId} exists in Run ${runId}; the original response cannot be rebuilt.`,
      { runId, accessId }
    )
  }
  return exposeAccessRow(row)
}

/**
 * §5.3 replay: rebuild the original response from the immutable access descriptor and the referenced
 * posts. Never issues the list/read query again, so the cursor, `nextSince`, `hasMore` and the
 * high-water mark replay byte-for-byte.
 *
 * A referenced post that is not in this Run is `board_replay_unavailable`. A closed Board refuses the
 * replay as well: §5.3 reauthorizes every replay, including the closed state.
 */
export function replayBoardAccess(
  db: BoardDatabase,
  input: { runId: string; accessId: string }
): BoardAccessReplay {
  const access = getBoardAccess(db, input.runId, input.accessId)
  requireOpen(assertBoardEnabled(db, input.runId), input.runId)
  if (access.operation === 'read') {
    const descriptor = access.responseDescriptor as BoardReadResponseDescriptor
    return {
      operation: 'read',
      access,
      post: postDetailOf(readPostRowForReplay(db, input.runId, descriptor.postId))
    }
  }
  const descriptor = access.responseDescriptor as BoardListResponseDescriptor
  const rows = access.returnedIds.map((postId) => readPostRowForReplay(db, input.runId, postId))
  return {
    operation: 'list',
    access,
    page: {
      posts: rows.map(postMetadataOf),
      nextSince: descriptor.nextSince,
      hasMore: descriptor.hasMore,
      highWater: descriptor.highWater
    }
  }
}

function readPostRowForReplay(db: BoardDatabase, runId: string, postId: string): BoardPostRow {
  const row = db.db
    .prepare(
      `SELECT ${POST_COLUMN_LIST} FROM orchestration_board_posts WHERE run_id = ? AND post_id = ?`
    )
    .get(runId, postId) as BoardPostRow | undefined
  if (!row) {
    throw boardRefusal(
      'board_replay_unavailable',
      `The referenced Board post ${postId} is no longer available in Run ${runId}; the recorded replay cannot be rebuilt.`,
      { runId, postId }
    )
  }
  return row
}
