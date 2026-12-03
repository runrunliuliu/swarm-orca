import { defineMethod } from '../../../core'
import {
  BoardCloseParams,
  BoardRevokeMemberParams
} from '../../../../../../shared/rpc-contract/orchestration-board-params'
import { closeBoard, revokeBoardMember } from '../../../../orchestration/db/board/board-store'
import {
  boardCallerProof,
  optionalBoardReceiptChannel,
  requireBoardOwner
} from './board-authorization'
import { emitBoardUpdated } from './board-updated-event'

/**
 * `orchestration.boardClose` — one-way close, Run owner only (§3.3, §5.5).
 *
 * A repeat answers `changed: false` with the same `closedAt` and does not advance the revision, which is
 * what makes the mutation safe to retry without a request id. The receipt is recorded when the request
 * carries one (the store writes it inside the transaction); it is the only place the closing authority is
 * written down, because `orchestration_boards` has no authority column in the frozen schema.
 */
export const BOARD_CLOSE_METHOD = defineMethod({
  name: 'orchestration.boardClose',
  params: BoardCloseParams,
  handler: (params, ctx) => {
    const proof = boardCallerProof(ctx, params.from)
    const authority = requireBoardOwner(ctx, proof, params.run)
    const closed = closeBoard(
      ctx.runtime.getOrchestrationDb(),
      { runId: params.run, authority },
      optionalBoardReceiptChannel(ctx)
    )
    // An idempotent repeat did not advance the revision, so it is not a change worth a hint.
    if (closed.changed) {
      emitBoardUpdated(ctx, params.run, closed.revision)
    }
    return { closedAt: closed.closedAt, revision: closed.revision, changed: closed.changed }
  }
})

/**
 * `orchestration.boardRevokeMember` — append-only revocation, Run owner only (§5.2, option A).
 *
 * The row alone is the fence: this does not inspect Dispatch settlement and calls no stop/release path,
 * so it takes effect while the Worker is still inside stop grace. A repeat answers `changed: false`.
 */
export const BOARD_REVOKE_MEMBER_METHOD = defineMethod({
  name: 'orchestration.boardRevokeMember',
  params: BoardRevokeMemberParams,
  handler: (params, ctx) => {
    const proof = boardCallerProof(ctx, params.from)
    const authority = requireBoardOwner(ctx, proof, params.run)
    const revoked = revokeBoardMember(
      ctx.runtime.getOrchestrationDb(),
      {
        runId: params.run,
        dispatchId: params.dispatch,
        authority,
        reason: params.reason
      },
      optionalBoardReceiptChannel(ctx)
    )
    if (revoked.changed) {
      emitBoardUpdated(ctx, params.run, revoked.revision)
    }
    return {
      revocation: {
        runId: revoked.revocation.run_id,
        dispatchId: revoked.revocation.dispatch_id,
        revokedAt: revoked.revocation.revoked_at,
        reason: revoked.revocation.reason
      },
      revision: revoked.revision,
      changed: revoked.changed
    }
  }
})

export const BOARD_OWNER_RPC_METHODS = [BOARD_CLOSE_METHOD, BOARD_REVOKE_MEMBER_METHOD]
