// The `boardList` / `boardRead` response shape and its §5.3 replay.
//
// Both methods answer with the same envelope so a replay is a *re-rendering*, not a second contract:
//   { page | post, revision, access: { accessId, accessSeq, operation } }
// The `access` block is the audit row the caller just created (or, on a replay, the one already
// recorded), and `revision` is the Board revision it was created at. Everything else — the page, its
// cursor, its high-water mark — is rebuilt from the stored descriptor, never re-queried.
import type { RpcContext } from '../../../core'
import { replayBoardAccess } from '../../../../orchestration/db/board/board-store'
import type {
  BoardAccessDescriptor,
  BoardAccessReplay,
  BoardMutationReceipt,
  BoardPostDetail,
  BoardPostListPage
} from '../../../../orchestration/db/board/board-types'
import { boardRefusal } from '../../../../orchestration/db/board/board-types'

/**
 * Bytes of the durable receipt this request persists *beside* the Board access row (§5.3: receipt bytes
 * count toward the access storage budget).
 *
 * The Board access descriptor's own bytes are counted by `appendBoardAccess`, because the store builds
 * that descriptor; what the store cannot see is the native binding the executor stores with it
 * (`mutation_receipts`' identity columns). This is the serialized size of exactly those four fields, so
 * the two halves add up to the receipt's real footprint instead of one number being asserted on trust.
 */
export function boardReceiptBindingBytes(ctx: RpcContext): number {
  const binding = ctx.orchestrationMutation
  if (!binding) {
    return 0
  }
  return Buffer.byteLength(
    JSON.stringify({
      callerFingerprint: binding.callerFingerprint,
      requestId: binding.requestId,
      method: binding.method,
      payloadHash: binding.payloadHash
    }),
    'utf8'
  )
}

/** The `kind: 'access'` arm of the store's receipt: id + sequence + revision, never content. */
export type BoardAccessReceipt = Extract<BoardMutationReceipt, { kind: 'access' }>

export type BoardAccessRef = {
  accessId: string
  accessSeq: number
  operation: BoardAccessDescriptor['operation']
}

export type BoardListResponse = {
  page: BoardPostListPage
  revision: number
  access: BoardAccessRef
}

export type BoardReadResponse = {
  post: BoardPostDetail
  revision: number
  access: BoardAccessRef
}

export function boardListResponse(
  page: BoardPostListPage,
  revision: number,
  access: BoardAccessRef
): BoardListResponse {
  return { page, revision, access }
}

export function boardReadResponse(
  post: BoardPostDetail,
  revision: number,
  access: BoardAccessRef
): BoardReadResponse {
  return { post, revision, access }
}

/**
 * The stored receipt from a previous, completed call, if this invocation is a replay.
 *
 * The executor only re-invokes a descriptor method on a replay, and hands it `ctx.replayedMutationReceipt`.
 * A receipt of another kind, of another Run, or for the other operation is `board_replay_unavailable`:
 * a replay must fail explicitly rather than answer with a different request's result.
 */
export function replayedBoardAccess(
  ctx: RpcContext,
  runId: string,
  operation: 'list' | 'read',
  readerDispatchId: string
): { replay: BoardAccessReplay; receipt: BoardAccessReceipt } | undefined {
  const recorded: unknown = ctx.replayedMutationReceipt
  if (recorded === undefined) {
    return undefined
  }
  if (
    !isBoardAccessReceipt(recorded) ||
    recorded.runId !== runId ||
    recorded.operation !== operation
  ) {
    throw boardRefusal(
      'board_replay_unavailable',
      `Request ${ctx.orchestrationMutation?.requestId ?? 'unknown'} recorded a different Board operation for Run ${runId}; it cannot be replayed as ${operation}.`,
      { runId, expected: operation }
    )
  }
  // Re-authorization already happened in the handler (member + revocation + Run + closed state); the
  // reader dispatch is passed in as well so the rebuild itself re-checks the §5.2 fence, which closes
  // the window between the handler's check and the rebuild (review P3-1).
  const replay = replayBoardAccess(ctx.runtime.getOrchestrationDb(), {
    runId,
    accessId: recorded.accessId,
    readerDispatchId: readerDispatchId
  })
  return { replay, receipt: recorded }
}

export function isBoardAccessReceipt(value: unknown): value is BoardAccessReceipt {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false
  }
  const candidate = value as Record<string, unknown>
  return (
    candidate.kind === 'access' &&
    typeof candidate.runId === 'string' &&
    typeof candidate.revision === 'number' &&
    typeof candidate.accessId === 'string' &&
    typeof candidate.accessSeq === 'number' &&
    (candidate.operation === 'list' || candidate.operation === 'read')
  )
}

/** The access reference for a fresh call: the row the store just appended. */
export function boardAccessRef(access: BoardAccessDescriptor): BoardAccessRef {
  return { accessId: access.accessId, accessSeq: access.seq, operation: access.operation }
}

/** The access reference for a replay: the receipt's own reference, so the envelope replays unchanged. */
export function replayedAccessRef(receipt: BoardAccessReceipt): BoardAccessRef {
  return {
    accessId: receipt.accessId,
    accessSeq: receipt.accessSeq,
    operation: receipt.operation
  }
}
