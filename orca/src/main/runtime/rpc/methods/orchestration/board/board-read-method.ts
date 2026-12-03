import { defineMethod } from '../../../core'
import { BoardReadParams } from '../../../../../../shared/rpc-contract/orchestration-board-params'
import { appendBoardAccess, readBoardPost } from '../../../../orchestration/db/board/board-store'
import type { BoardReadResponseDescriptor } from '../../../../orchestration/db/board/board-types'
import {
  boardAccessRef,
  boardReadResponse,
  boardReceiptBindingBytes,
  replayedAccessRef,
  replayedBoardAccess
} from './board-member-responses'
import {
  optionalBoardCallerProof,
  requireBoardMember,
  requireBoardReceiptChannel
} from './board-authorization'
import { emitBoardUpdated } from './board-updated-event'

/**
 * `orchestration.boardRead` — one full post, audited (§5.1, §5.3).
 *
 * The post is read first but returned only after the access row is appended: a refusal to record the
 * read (closed Board, revoked member, quota, rate) must not hand out the body it refused to audit. The
 * audit row stores the post id and the response size, never the body.
 *
 * A replay returns the same post from the stored descriptor plus the audit reference from the receipt —
 * the same envelope a fresh read produces — and appends no second access row.
 */
export const BOARD_READ_METHOD = defineMethod({
  name: 'orchestration.boardRead',
  params: BoardReadParams,
  handler: (params, ctx) => {
    const proof = optionalBoardCallerProof(ctx, params.from)
    const member = requireBoardMember(ctx, proof, params.run)
    const recordReceipt = requireBoardReceiptChannel(ctx, 'orchestration.boardRead')

    const replayed = replayedBoardAccess(ctx, params.run, 'read', member.dispatchId)
    if (replayed && replayed.replay.operation === 'read') {
      return boardReadResponse(
        replayed.replay.post,
        replayed.receipt.revision,
        replayedAccessRef(replayed.receipt)
      )
    }

    const db = ctx.runtime.getOrchestrationDb()
    const post = readBoardPost(db, params.run, params.post)
    const responseDescriptor: BoardReadResponseDescriptor = {
      schemaVersion: 1,
      kind: 'read',
      postId: post.postId
    }
    const appended = appendBoardAccess(
      db,
      {
        runId: params.run,
        reader: { dispatchId: member.dispatchId, terminalId: member.terminalId },
        operation: 'read',
        query: { postId: post.postId },
        returnedIds: [post.postId],
        responseDescriptor,
        responseBytes: Buffer.byteLength(JSON.stringify(post), 'utf8'),
        receiptBytes: boardReceiptBindingBytes(ctx)
      },
      recordReceipt
    )
    emitBoardUpdated(ctx, params.run, appended.revision)
    return boardReadResponse(post, appended.revision, boardAccessRef(appended.access))
  }
})
