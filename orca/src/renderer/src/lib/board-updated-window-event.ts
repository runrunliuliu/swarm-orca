/**
 * Renderer-internal fan-out for the Native Board revision hint (issue #138 / D3).
 *
 * The host publishes `orchestration.board.updated` on the supported client-event stream; this module
 * turns it into a window event so the component that owns a Board projection (issue #141 / D6) can
 * subscribe without every publisher knowing about that view. The detail is the frozen payload plus the
 * environment that published it; it carries no title, body or post id.
 *
 * Consumers must treat it as a *hint*: revision is monotonic per Run, so a jump (or a reconnect, which
 * can lose events entirely) means "re-read the authoritative projection", never "apply a delta".
 */
import type { BoardUpdatedEvent } from '../../../shared/runtime-client-events'

export const BOARD_UPDATED_EVENT = 'orca:board-updated'

/** `environmentId` names the runtime authority that published; absent means the local desktop host. */
export type BoardUpdatedWindowDetail = BoardUpdatedEvent & {
  environmentId?: string | null
}

export function emitBoardUpdatedWindowEvent(detail: BoardUpdatedWindowDetail): void {
  window.dispatchEvent(new CustomEvent<BoardUpdatedWindowDetail>(BOARD_UPDATED_EVENT, { detail }))
}

/**
 * Malformed detail returns `null` rather than a defaulted object.
 *
 * A missing revision read as `0` would make a consumer treat the Board as "newer than what I have"
 * forever; absence has to stay absent. The parameter is `unknown` because a DOM event's detail is
 * untyped by construction, so nothing here needs a cast to read it.
 */
export function boardUpdatedWindowDetail(event: unknown): BoardUpdatedWindowDetail | null {
  if (typeof event !== 'object' || event === null) {
    return null
  }
  const detail: unknown = Reflect.get(event, 'detail')
  if (typeof detail !== 'object' || detail === null) {
    return null
  }
  const runId: unknown = Reflect.get(detail, 'runId')
  const revision: unknown = Reflect.get(detail, 'revision')
  const latestPostSeq: unknown = Reflect.get(detail, 'latestPostSeq')
  const latestAccessSeq: unknown = Reflect.get(detail, 'latestAccessSeq')
  if (
    typeof runId !== 'string' ||
    typeof revision !== 'number' ||
    typeof latestPostSeq !== 'number' ||
    typeof latestAccessSeq !== 'number'
  ) {
    return null
  }
  const environmentId: unknown = Reflect.get(detail, 'environmentId')
  return {
    type: 'orchestration.board.updated',
    runId,
    revision,
    latestPostSeq,
    latestAccessSeq,
    ...(typeof environmentId === 'string' ? { environmentId } : {})
  }
}
