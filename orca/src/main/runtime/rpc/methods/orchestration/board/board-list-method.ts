import { defineMethod } from '../../../core'
import { BoardListParams } from '../../../../../../shared/rpc-contract/orchestration-board-params'
import {
  appendBoardAccess,
  assertBoardEnabled,
  listBoardPosts
} from '../../../../orchestration/db/board/board-store'
import { clampPageLimit, normalizeCursor } from '../../../../orchestration/db/board/board-admission'
import type { BoardListResponseDescriptor } from '../../../../orchestration/db/board/board-types'
import {
  boardAccessRef,
  boardListResponse,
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
 * `orchestration.boardList` — metadata page, audited (§5.1, §5.3).
 *
 * Order is the contract: authorize, read, **append the access row, then return**. If the audit row cannot
 * be written (closed Board, revoked member, quota, rate) the page never leaves the handler, so a
 * `board_closed` refusal cannot leak content that the admission just refused to record.
 *
 * A replay re-authorizes (member, revocation, Run, closed state) and rebuilds the page from the stored
 * descriptor, so `nextSince`/`hasMore`/`highWater` come back byte-for-byte and no second access row is
 * created.
 */
export const BOARD_LIST_METHOD = defineMethod({
  name: 'orchestration.boardList',
  params: BoardListParams,
  handler: (params, ctx) => {
    const proof = optionalBoardCallerProof(ctx, params.from)
    const member = requireBoardMember(ctx, proof, params.run)
    const recordReceipt = requireBoardReceiptChannel(ctx, 'orchestration.boardList')

    const replayed = replayedBoardAccess(ctx, params.run, 'list', member.dispatchId)
    if (replayed && replayed.replay.operation === 'list') {
      return boardListResponse(
        replayed.replay.page,
        replayed.receipt.revision,
        replayedAccessRef(replayed.receipt)
      )
    }

    const db = ctx.runtime.getOrchestrationDb()
    // One source for the two page rules: the audit row must record the *effective* cursor and limit,
    // which is what the store's own reader applies.
    const limits = assertBoardEnabled(db, params.run).limits
    const since = normalizeCursor(params.since, 'since')
    const limit = clampPageLimit(params.limit, limits)
    const tag = params.tag ?? null
    const author = params.author ?? null
    const page = listBoardPosts(db, {
      runId: params.run,
      since: params.since,
      limit: params.limit,
      ...(params.tag === undefined ? {} : { tag: params.tag }),
      ...(params.author === undefined ? {} : { author: params.author })
    })
    const responseDescriptor: BoardListResponseDescriptor = {
      schemaVersion: 1,
      kind: 'list',
      filters: { tag, author },
      since,
      limit,
      nextSince: page.nextSince,
      hasMore: page.hasMore,
      highWater: page.highWater
    }
    const appended = appendBoardAccess(
      db,
      {
        runId: params.run,
        reader: { dispatchId: member.dispatchId, terminalId: member.terminalId },
        operation: 'list',
        query: { since, limit, tag, author },
        returnedIds: page.posts.map((post) => post.postId),
        responseDescriptor,
        responseBytes: Buffer.byteLength(JSON.stringify(page), 'utf8'),
        receiptBytes: boardReceiptBindingBytes(ctx)
      },
      recordReceipt
    )
    // A replay returned above; this is a fresh audited read, so the counter it moved is a new revision.
    emitBoardUpdated(ctx, params.run, appended.revision)
    return boardListResponse(page, appended.revision, boardAccessRef(appended.access))
  }
})
