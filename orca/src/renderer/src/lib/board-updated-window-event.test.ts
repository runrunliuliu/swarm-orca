import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RuntimeClientEventStreamMessage } from '../../../shared/runtime-client-events'
import { isRuntimeClientEvent } from '../runtime/runtime-client-events'
import {
  BOARD_UPDATED_EVENT,
  boardUpdatedWindowDetail,
  emitBoardUpdatedWindowEvent
} from './board-updated-window-event'

/**
 * The renderer half of the Board hint (issue #138 / D3).
 *
 * Two properties matter here and neither is about presenting a Board: the decoder must accept the
 * event this build publishes, and it must keep *dropping* a type it does not know. The second is what
 * makes `orchestration.board.updated` safe to add to an already-shipped stream: an older client that
 * predates the type receives it on `runtime.clientEvents.subscribe`, fails the arm check, and ignores
 * it — no error, no widget, no wrong fallback into the worktree-activation branch.
 */
describe('orchestration.board.updated on the renderer client-event stream', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('accepts the Board hint', () => {
    const message: RuntimeClientEventStreamMessage = {
      type: 'orchestration.board.updated',
      runId: 'run_1',
      revision: 4,
      latestPostSeq: 2,
      latestAccessSeq: 3
    }
    expect(isRuntimeClientEvent(message)).toBe(true)
  })

  it('drops a type this build does not know instead of rejecting or misrouting it', () => {
    // Standing in for a future host event: the decoder must not throw, and must not claim it.
    const future = {
      type: 'orchestration.board.futureHint',
      runId: 'run_1'
    }
    expect(isRuntimeClientEvent(future)).toBe(false)
  })

  it('fans the hint out to a window event with the publishing environment', () => {
    const dispatchEvent = vi.fn()
    vi.stubGlobal('window', { dispatchEvent })

    emitBoardUpdatedWindowEvent({
      type: 'orchestration.board.updated',
      runId: 'run_1',
      revision: 4,
      latestPostSeq: 2,
      latestAccessSeq: 3,
      environmentId: 'env-1'
    })

    const [event] = dispatchEvent.mock.calls[0]!
    expect(event.type).toBe(BOARD_UPDATED_EVENT)
    expect(boardUpdatedWindowDetail(event)).toEqual({
      type: 'orchestration.board.updated',
      runId: 'run_1',
      revision: 4,
      latestPostSeq: 2,
      latestAccessSeq: 3,
      environmentId: 'env-1'
    })
  })

  it('ignores a malformed hint rather than reading a missing revision as zero', () => {
    expect(
      boardUpdatedWindowDetail({ detail: { runId: 'run_1', revision: undefined } })
    ).toBeNull()
    expect(boardUpdatedWindowDetail({ detail: null })).toBeNull()
  })
})
