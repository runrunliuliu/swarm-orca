import { readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { defineMethod } from '../../../core'
import { BoardPostParams } from '../../../../../../shared/rpc-contract/orchestration-board-params'
import { appendBoardPost, assertBoardEnabled } from '../../../../orchestration/db/board/board-store'
import { boardRefusal } from '../../../../orchestration/db/board/board-types'
import { OrchestrationError } from '../../../../orchestration/orchestration-error'
import {
  optionalBoardCallerProof,
  requireBoardMember,
  requireBoardReceiptChannel
} from './board-authorization'
import { emitBoardUpdated } from './board-updated-event'

/**
 * `orchestration.boardPost` — append one post, member only (§5.1, §5.6).
 *
 * The store owns every bound (title/body bytes, tag count/bytes, per-Run quota, per-worker rate,
 * sequence allocation) and completes the mutation receipt inside its own transaction, so this handler
 * only resolves the author and hands the text over.
 */
export const BOARD_POST_METHOD = defineMethod({
  name: 'orchestration.boardPost',
  params: BoardPostParams,
  handler: (params, ctx) => {
    const proof = optionalBoardCallerProof(ctx, params.from)
    const member = requireBoardMember(ctx, proof, params.run)
    const recordReceipt = requireBoardReceiptChannel(ctx, 'orchestration.boardPost')
    const db = ctx.runtime.getOrchestrationDb()
    const body =
      params.body ??
      readBodyFile(
        params.bodyFile ?? '',
        params.run,
        assertBoardEnabled(db, params.run).limits.bodyMaxBytes
      )
    const appended = appendBoardPost(
      db,
      {
        runId: params.run,
        author: { dispatchId: member.dispatchId, terminalId: member.terminalId },
        title: params.title,
        body,
        ...(params.tag === undefined ? {} : { tags: params.tag })
      },
      recordReceipt
    )
    // After commit only: the hint announces a revision a rollback could otherwise have erased.
    emitBoardUpdated(ctx, params.run, appended.revision)
    return { post: appended.post, revision: appended.revision, postCount: appended.postCount }
  }
})

/**
 * `--body-file`: read on the runtime host, bounded before the read.
 *
 * The size is checked from `stat` first, so a multi-gigabyte file is refused instead of buffered; the
 * limit is the Run's frozen `bodyMaxBytes` (never a second constant) and the refusal carries the same
 * §5.6 code and data shape the store produces. A remote caller's path is its own host's, which is why
 * the CLI may also send `--body`: this Task only makes the RPC shape support both (D3 chooses).
 */
function readBodyFile(path: string, runId: string, bodyMaxBytes: number): string {
  const absolute = resolve(path)
  let size: number
  try {
    size = statSync(absolute).size
  } catch {
    throw new OrchestrationError('invalid_argument', `Cannot read --body-file ${path}.`, { path })
  }
  if (size > bodyMaxBytes) {
    throw boardRefusal(
      'board_quota_exceeded',
      `--body-file ${path} is ${size} bytes; this Run's Board allows ${bodyMaxBytes} bytes per post body.`,
      { runId, bound: 'bodyMaxBytes', limit: bodyMaxBytes, used: size, requested: size }
    )
  }
  try {
    return readFileSync(absolute, 'utf8')
  } catch {
    throw new OrchestrationError('invalid_argument', `Cannot read --body-file ${path}.`, { path })
  }
}
