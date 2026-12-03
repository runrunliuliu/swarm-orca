// The commit-time `orchestration.board.updated` hint (issue #138 / D3, record §5.7).
//
// Why this lives beside the RPC methods instead of inside the store: the store writes rows, not
// events, and the frozen rule is "emit only after commit" — a hint published from inside the write
// transaction would announce a revision a rollback could erase. Every caller here runs *after* its
// store call returned, so the rows are durable; a Board whose row cannot be re-read (only reachable
// through a damaged record, which the store refuses before writing) simply publishes nothing rather
// than turning a committed write into a failed RPC.
//
// The payload is `{runId, revision, latestPostSeq, latestAccessSeq}` and nothing else: no title, no
// body, no post id. Content stays behind `boardInspect`/`boardRead`, so a listener that is not an
// authorized reader learns only that a revision moved.
//
// The two sequence numbers are read after commit, so a concurrent append can make them *newer* than
// this write's revision. That is deliberate: they are a place-holder for "the Board moved", and the
// consumer compares them with its own high-water marks and re-reads `boardInspect`. They are never
// used to reconstruct a delta, and `revision` is the value this write produced.
import type { RpcContext } from '../../../core'
import { readBoardAdminState } from '../../../../orchestration/db/board/board-store'

export function emitBoardUpdated(ctx: RpcContext, runId: string, revision: number): void {
  const state = readBoardAdminState(ctx.runtime.getOrchestrationDb(), runId)
  if (!state) {
    return
  }
  ctx.runtime.notifyBoardUpdated({
    runId,
    revision,
    latestPostSeq: state.board.next_post_seq,
    latestAccessSeq: state.board.next_access_seq
  })
}
