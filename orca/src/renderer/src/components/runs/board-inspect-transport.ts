import { BOARD_UPDATED_EVENT, boardUpdatedWindowDetail } from '@/lib/board-updated-window-event'
import type { BoardInspectWire } from '@/lib/runs-wire-types'
import type { BoardInspectCall } from './RunBoardPanel'

/**
 * Transport seams for the Board tab, kept out of the component so the panel stays a request/view
 * module: the revision hint is a UI-only event a test can drive without a DOM dispatch, and the
 * inspect call is the one RPC the observer path uses.
 */

/**
 * The renderer-side subscription to the UI-only revision hint. Kept as a function so a test can
 * drive invalidation without dispatching a DOM event and a component never learns the event shape.
 */
export function createBoardRevisionSubscription(): (
  runId: string,
  listener: () => void
) => () => void {
  return (runId, listener) => {
    const handler = (event: Event): void => {
      const detail = boardUpdatedWindowDetail(event)
      // A detail without a revision is malformed (`null`), and must not be read as "newer".
      if (!detail || detail.runId !== runId) {
        return
      }
      listener()
    }
    window.addEventListener(BOARD_UPDATED_EVENT, handler)
    return () => window.removeEventListener(BOARD_UPDATED_EVENT, handler)
  }
}

/** Default transport for the Board tab, exposed so the Runs page can pass one seam down. */
export function createBoardInspectCall(
  callRpc: <TResult>(method: string, params?: unknown) => Promise<TResult>
): BoardInspectCall {
  return async (args) => callRpc<BoardInspectWire>('orchestration.boardInspect', args)
}
