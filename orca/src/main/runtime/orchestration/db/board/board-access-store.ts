// Access append (the audit mutation behind boardList/boardRead), the stored descriptor reader, and the
// §5.3 replay that rebuilds a response from immutable rows instead of re-running the query.
import { assertBoardEnabled } from './board-admin-state'
import {
  enforceAccessQuota,
  enforceWorkerRate,
  invalidArgument,
  requireDispatchInRun,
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
  BoardMutationReceipt,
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
  /**
   * Serialized bytes of the durable half of the receipt that this table does not hold: the native
   * request/payload/authority binding the caller persists beside the Board row (§5.3: "receipt bytes
   * count toward the access storage budget").
   *
   * REQUIRED, deliberately (review P3-8): the store adds the bytes of the descriptor receipt it hands to
   * `recordReceipt` itself, but it cannot see what the caller persists around it, and an omitted number
   * would silently undercount the 64 MiB bound. A caller that persists no native binding passes `0`; a
   * caller that does passes the exact serialized size (`boardReceiptBindingBytes` in the RPC layer). The
   * value is part of both access bounds and of `access_bytes_total`.
   */
  receiptBytes: number
}

/**
 * Append one immutable access row: the audit record of a list/read, never the returned bodies.
 *
 * The budget is the *stored* footprint, in three components — the serialized query, the returned ids,
 * the response descriptor, plus the two receipt halves (§5.3). `maxAccessRowBytes` bounds one audit row
 * and `maxAccessBytes` bounds the Run's whole audit storage, both independent of how much content the
 * reads returned.
 *
 * Order inside the transaction: closed → revoked → Dispatch-in-Run → sequence/revision → budget →
 * insert → counters → receipt → `COMMIT`. Sequence and revision are computed in memory before the
 * budget check because the receipt descriptor names them; nothing is written unless the check passes.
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
  if (!Number.isSafeInteger(input.receiptBytes) || input.receiptBytes < 0) {
    throw invalidArgument('receiptBytes must be a non-negative integer')
  }
  const queryJson = JSON.stringify(input.query)
  const returnedIdsJson = JSON.stringify(input.returnedIds)
  const descriptorJson = JSON.stringify(input.responseDescriptor)
  const descriptorBytes =
    utf8Bytes(queryJson) + utf8Bytes(returnedIdsJson) + utf8Bytes(descriptorJson)
  const accessId = generateId('bacc')

  const transaction = beginLifecycleWriteTransaction(db.db, 'board_append_access')
  try {
    const state = assertBoardEnabled(db, input.runId)
    requireOpen(state, input.runId)
    requireMemberNotRevoked(db, input.runId, input.reader.dispatchId)
    // §3.2: the reader is a Dispatch of *this* Run (review P2-2).
    requireDispatchInRun(db, input.runId, input.reader.dispatchId)
    const seq = state.board.next_access_seq + 1
    const revision = state.board.revision + 1
    const receipt: BoardMutationReceipt = {
      kind: 'access',
      runId: input.runId,
      revision,
      accessId,
      accessSeq: seq,
      operation: input.operation
    }
    const receiptBytes = utf8Bytes(JSON.stringify(receipt)) + input.receiptBytes
    const rowBytes = descriptorBytes + receiptBytes
    enforceAccessQuota(state, rowBytes)
    enforceWorkerRate(db, state, input.reader.dispatchId, 'accesses')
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
    recordReceipt?.(receipt)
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
 * A referenced post that is not in this Run is `board_replay_unavailable`. Re-authorization is part of
 * the replay (§5.3): a closed Board refuses it, and when the caller names the reading Dispatch a §5.2
 * revocation refuses it too — the RPC layer passes it so a former member cannot recover content
 * through a receipt from before the cut (review P3-1).
 */
export function replayBoardAccess(
  db: BoardDatabase,
  input: { runId: string; accessId: string; readerDispatchId?: string }
): BoardAccessReplay {
  const access = getBoardAccess(db, input.runId, input.accessId)
  requireOpen(assertBoardEnabled(db, input.runId), input.runId)
  if (input.readerDispatchId !== undefined) {
    requireMemberNotRevoked(db, input.runId, input.readerDispatchId)
  }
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
