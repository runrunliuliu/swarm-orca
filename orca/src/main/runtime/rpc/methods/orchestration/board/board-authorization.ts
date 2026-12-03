// Board RPC authorization: one caller proof, one role decision, one owner predicate (§5.1/§5.4).
//
// Every Board method obtains its proof here and nowhere else, because the two rules M0 freezes are easy
// to get subtly wrong in a handler:
//   * a client-supplied terminal id is never identity — the proof comes from the live PTY, and when the
//     caller declares `--from` it must equal the attested handle;
//   * "owner" is not the same test on a strict Run and on an ordinary one: `assertStrictCoordinator`
//     returns early when the Run has no pinned policy, so an owner method also has to check the Run
//     *binding*. Doing that per method is how one of the two paths eventually gets skipped.
import type { RpcContext } from '../../../core'
import type { OrchestrationCompatibilityCallerAuthority } from '../../../../runtime-terminal-contracts'
import { OrchestrationError } from '../../../../orchestration/orchestration-error'
import {
  assertBoardMember,
  assertObserver,
  resolveBoardCaller,
  type BoardCallerProof
} from '../../../../orchestration/db/board/board-member'
import { boardRefusal } from '../../../../orchestration/db/board/board-types'
import type {
  BoardAuthorityRef,
  BoardCallerRole,
  BoardMemberRole,
  BoardObserverRole,
  BoardReceiptRecorder
} from '../../../../orchestration/db/board/board-types'
import {
  assertStrictCoordinator,
  requireStrictTerminalCaller
} from '../../../strict-coordinator-authority'

/**
 * The live caller proof for this request.
 *
 * A declared `from` is compared with the attested handle (not trusted as proof), which is the same
 * refusal `startGrantMint` gives a caller that names a terminal it does not own.
 */
export function boardCallerProof(
  ctx: RpcContext,
  declaredFrom: string | undefined
): OrchestrationCompatibilityCallerAuthority {
  return requireStrictTerminalCaller(
    ctx.runtime,
    ctx.orchestrationCompatibilityEvidence,
    declaredFrom
  )
}

/**
 * The proof for a method an observer may call, or `undefined` when the caller presented none.
 *
 * M0 §5.4 gives the control-plane operator (desktop main process IPC / orcad RPC) the observer role on
 * `boardInspect`/`boardExport` *without* member evidence, so requiring a terminal proof there would make
 * the UI/archive half of the contract unreachable. The absence must be real, though: a request that
 * names `--from` while carrying no proof is a claim, and it goes through the same refusal as any other
 * forged handle. Evidence that is present but does not verify is likewise a failed claim, never a free
 * observer read — `boardCallerProof` throws for it.
 */
export function optionalBoardCallerProof(
  ctx: RpcContext,
  declaredFrom: string | undefined
): BoardCallerProof | undefined {
  const evidence = ctx.orchestrationCompatibilityEvidence
  if ((!evidence || !evidence.terminalHandle) && declaredFrom === undefined) {
    return undefined
  }
  return boardCallerProof(ctx, declaredFrom)
}

/** §5.1: the one shared predicate, with the runtime consulted only for the live identity behind the proof. */
export function boardCallerRole(
  ctx: RpcContext,
  proof: BoardCallerProof | undefined,
  runId: string
): BoardCallerRole {
  return resolveBoardCaller(ctx.runtime, ctx.runtime.getOrchestrationDb(), runId, proof)
}

/** `boardPost`/`boardList`/`boardRead`: a member Dispatch of this Run, audited by its access row. */
export function requireBoardMember(
  ctx: RpcContext,
  proof: BoardCallerProof | undefined,
  runId: string
): BoardMemberRole {
  return assertBoardMember(boardCallerRole(ctx, proof, runId))
}

/**
 * `boardInspect`/`boardExport`: the Run owner or the control-plane observer, never a member.
 *
 * The member check runs first on purpose: a member that could choose the observer role would read
 * without the access row every member read records (§5.4 row 3). `proof` is optional here only: no
 * evidence at all is the control-plane observer, while a member that *does* present evidence is
 * refused rather than allowed to read unaudited.
 */
export function requireBoardObserver(
  ctx: RpcContext,
  proof: BoardCallerProof | undefined,
  runId: string
): BoardObserverRole {
  return assertObserver(boardCallerRole(ctx, proof, runId))
}

/**
 * `boardClose`/`boardRevokeMember`: the verified Run owner.
 *
 * Both checks are required. On a strict Run the pin is the authority (`assertStrictCoordinator`
 * refuses any other terminal). On an ordinary Run that assertion is a no-op, so the Run binding decides:
 * the caller must be the coordinator this Run is bound to, compared by pane/session key rather than by
 * handle alone (a handle can be re-minted).
 *
 * `board_owner_required` is not in M0 §5.6's original list; the Coordinator added it (Decision D1) so
 * "this caller is neither the pinned owner nor this Run's bound coordinator" is a code a client can act
 * on instead of prose.
 */
export function requireBoardOwner(
  ctx: RpcContext,
  proof: BoardCallerProof,
  runId: string
): BoardAuthorityRef {
  assertStrictCoordinator(ctx, runId)
  const db = ctx.runtime.getOrchestrationDb()
  const bound = db
    .runsBoundToCoordinator({
      terminalHandle: proof.terminalHandle,
      paneKey: proof.paneKey,
      orcaSessionId: ctx.orchestrationCaller?.orcaSessionId ?? null
    })
    .some((run) => run.id === runId)
  if (!bound) {
    throw boardOwnerRequired(runId, proof.terminalHandle)
  }
  return { role: 'run_owner', terminalHandle: proof.terminalHandle, paneKey: proof.paneKey }
}

function boardOwnerRequired(runId: string, terminalHandle: string): OrchestrationError {
  return new OrchestrationError(
    'board_owner_required',
    `Terminal ${terminalHandle} is not the owner of Run ${runId}. Closing or revoking on a Board belongs to the Run's verified owner.`,
    { runId, runIdIsBinding: true }
  )
}

/**
 * The durable receipt channel, or a refusal.
 *
 * `ctx.recordMutationReceipt` is only set when the request carried an `orchestrationRequestId` and the
 * method is a durable mutation. Without it the store cannot write the §5.3/§5.6 receipt in its own
 * transaction, and a member read would be served with no audit row — the "unaudited content" §5.6
 * forbids. Fail closed instead of serving it.
 */
export function requireBoardReceiptChannel(ctx: RpcContext, method: string): BoardReceiptRecorder {
  const record = ctx.recordMutationReceipt
  if (!record) {
    throw boardRefusal(
      'board_capability_missing',
      `${method} needs a durable mutation request id (--retry-request) so its Board access receipt is recorded with the write. No content was returned.`,
      { method, reason: 'durable_request_id_missing' }
    )
  }
  return record
}

/** The optional receipt channel: close/revoke keep their audit reference when one is available. */
export function optionalBoardReceiptChannel(ctx: RpcContext): BoardReceiptRecorder | undefined {
  return ctx.recordMutationReceipt
}
