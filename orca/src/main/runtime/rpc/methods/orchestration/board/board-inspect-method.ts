import { defineMethod } from '../../../core'
import { BoardInspectParams } from '../../../../../../shared/rpc-contract/orchestration-board-params'
import {
  boardCounts,
  boardExportPage,
  listBoardPosts,
  readBoardPost
} from '../../../../orchestration/db/board/board-store'
import { boardCallerProof, requireBoardObserver } from './board-authorization'

/**
 * `orchestration.boardInspect` — owner/observer view, read-only (§5.4, §5.5).
 *
 * Deliberately **not** a durable mutation: it appends no access row and stores no receipt. A UI that polls
 * it must not be able to manufacture Worker reads (§5.4) or consume the bounded mutation ledger.
 *
 * The member check runs first inside `requireBoardObserver`: a member presenting member evidence here is
 * refused `board_observer_required` instead of silently reading un-audited.
 */
export const BOARD_INSPECT_METHOD = defineMethod({
  name: 'orchestration.boardInspect',
  params: BoardInspectParams,
  handler: (params, ctx) => {
    const proof = boardCallerProof(ctx, params.from)
    requireBoardObserver(ctx, proof, params.run)
    const db = ctx.runtime.getOrchestrationDb()
    const page = listBoardPosts(db, {
      runId: params.run,
      since: params.cursor,
      limit: params.limit,
      ...(params.tag === undefined ? {} : { tag: params.tag }),
      ...(params.author === undefined ? {} : { author: params.author })
    })
    const post =
      params.post === undefined ? undefined : readBoardPost(db, params.run, params.post)
    // The audit page reuses the snapshot-bound export reader, so inspection cannot page a Run
    // differently from an archive traversal. It is the only reader of access rows this layer has.
    const accesses =
      params.accessCursor === undefined && params.accessLimit === undefined
        ? undefined
        : boardExportPage(db, {
            runId: params.run,
            kind: 'accesses',
            ...(params.accessCursor === undefined ? {} : { cursor: params.accessCursor }),
            ...(params.accessLimit === undefined ? {} : { limit: params.accessLimit }),
            filters: {
              ...(params.tag === undefined ? {} : { tag: params.tag }),
              ...(params.author === undefined ? {} : { author: params.author })
            }
          })
    return {
      counts: boardCounts(db, params.run),
      page,
      ...(post === undefined ? {} : { post }),
      ...(accesses === undefined ? {} : { accesses })
    }
  }
})
