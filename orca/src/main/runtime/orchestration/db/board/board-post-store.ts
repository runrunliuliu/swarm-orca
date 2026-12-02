// Post append: validation, quota, rate, sequence allocation, insert and counters in one transaction.
import { assertBoardEnabled } from './board-admin-state'
import {
  enforcePostQuota,
  enforceWorkerRate,
  requireBody,
  requireDispatchInRun,
  requireMemberNotRevoked,
  requireOpen,
  requireTags,
  requireTitle
} from './board-admission'
import { utf8Bytes } from './board-rows'
import type {
  BoardAuthor,
  BoardDatabase,
  BoardPostAppendResult,
  BoardReceiptRecorder
} from './board-types'
import { generateId } from '../generated-id'
import {
  beginLifecycleWriteTransaction,
  commitLifecycleWriteTransaction,
  rollbackLifecycleWriteTransaction
} from '../lifecycle-transition'
import { exposeUtcTimestamp } from '../utc-timestamp'

export type BoardPostAppendInput = {
  runId: string
  author: BoardAuthor
  title: string
  body: string
  tags?: string[]
}

/**
 * Append one immutable post.
 *
 * Order inside the transaction is the frozen one: closed → revoked → Dispatch-in-Run → per-Run quota →
 * per-worker rate → `seq = next_post_seq + 1` → insert → counters/`revision` → receipt → `COMMIT`. The
 * checks before the sequence allocation mean a refusal cannot burn a `seq`.
 */
export function appendBoardPost(
  db: BoardDatabase,
  input: BoardPostAppendInput,
  recordReceipt?: BoardReceiptRecorder
): BoardPostAppendResult {
  const initial = assertBoardEnabled(db, input.runId)
  // Argument bounds are checked before the transaction: nothing has been read or written yet.
  const title = requireTitle(input.title, initial.limits, input.runId)
  const body = requireBody(input.body, initial.limits, input.runId)
  const tags = requireTags(input.tags ?? [], initial.limits, input.runId)
  const bodyBytes = utf8Bytes(body)
  const postId = generateId('bpost')

  const transaction = beginLifecycleWriteTransaction(db.db, 'board_append_post')
  try {
    const state = assertBoardEnabled(db, input.runId)
    requireOpen(state, input.runId)
    requireMemberNotRevoked(db, input.runId, input.author.dispatchId)
    // §3.2: the author is a Dispatch of *this* Run, not merely an id the caller supplied (review P2-2).
    requireDispatchInRun(db, input.runId, input.author.dispatchId)
    enforcePostQuota(state, bodyBytes)
    enforceWorkerRate(db, state, input.author.dispatchId, 'posts')
    const seq = state.board.next_post_seq + 1
    db.db
      .prepare(
        `INSERT INTO orchestration_board_posts (
           post_id, run_id, seq, author_dispatch_id, author_terminal_id,
           title, body, tags_json, body_bytes, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`
      )
      .run(
        postId,
        input.runId,
        seq,
        input.author.dispatchId,
        input.author.terminalId,
        title,
        body,
        JSON.stringify(tags),
        bodyBytes
      )
    const revision = state.board.revision + 1
    db.db
      .prepare(
        `UPDATE orchestration_boards
         SET next_post_seq = ?, post_count = post_count + 1,
             body_bytes_total = body_bytes_total + ?, revision = ?
         WHERE run_id = ?`
      )
      .run(seq, bodyBytes, revision, input.runId)
    const createdAt = (
      db.db
        .prepare('SELECT created_at FROM orchestration_board_posts WHERE post_id = ?')
        .get(postId) as { created_at: string }
    ).created_at
    recordReceipt?.({ kind: 'post', runId: input.runId, revision, postId, postSeq: seq })
    commitLifecycleWriteTransaction(db.db, transaction)
    return {
      post: {
        postId,
        runId: input.runId,
        seq,
        authorDispatchId: input.author.dispatchId,
        authorTerminalId: input.author.terminalId,
        title,
        tags,
        bodyBytes,
        createdAt: exposeUtcTimestamp(createdAt) ?? createdAt
      },
      revision,
      postCount: state.board.post_count + 1
    }
  } catch (error) {
    rollbackLifecycleWriteTransaction(db.db, transaction)
    throw error
  }
}
