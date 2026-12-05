import { translate } from '@/i18n/i18n'

/**
 * Board observation projections for the Runs view (§2–§3 of `docs/design/runs-page-ui.md`, #192).
 *
 * The premise of the whole module: a Board reply is not one status. **Configuration** (a structured
 * `board_disabled`), **closure** (`counts.closedAt`, still readable) and **freshness** (a failed
 * refresh keeps the same Run's last reply) are three dimensions, so they get three separate pieces
 * of state here instead of one enum or one error string. A refusal of access and a missing host
 * capability are their own cases: neither is OFF, empty, or a destructive error.
 *
 * Nothing here fetches, caches or infers. Each function maps a reply or a refusal the bridge already
 * decided onto the case a component must render.
 */

/** Board refusal → the state the panel must show, by the bridge's own code (§5.6). */
export type BoardPanelFailure =
  | 'board_disabled'
  | 'board_snapshot_stale'
  | 'board_quota_exceeded'
  | 'board_rate_limited'
  | 'board_member_revoked'
  | 'board_observer_required'
  | 'forbidden'
  | 'unavailable'
  | 'error'

export function boardFailureKind(error: unknown): BoardPanelFailure {
  const code =
    typeof error === 'object' && error !== null && typeof Reflect.get(error, 'code') === 'string'
      ? (Reflect.get(error, 'code') as string)
      : null
  switch (code) {
    case 'board_disabled':
    case 'board_snapshot_stale':
    case 'board_quota_exceeded':
    case 'board_rate_limited':
    case 'board_member_revoked':
    case 'board_observer_required':
    case 'forbidden':
      return code
    default:
      return code === 'method_not_found' || code === 'capability_missing' ? 'unavailable' : 'error'
  }
}

/**
 * What a Board refusal *means* to an observer. Configuration is not a failure, and a capability the
 * host never advertised is not a denial of this caller's access (§3.1 of the Runs page design).
 */
export type BoardFailureGroup = 'configuration' | 'denied' | 'unsupported' | 'error'

const BOARD_FAILURE_GROUP: Record<BoardPanelFailure, BoardFailureGroup> = {
  board_disabled: 'configuration',
  board_observer_required: 'denied',
  forbidden: 'denied',
  unavailable: 'unsupported',
  board_snapshot_stale: 'error',
  board_quota_exceeded: 'error',
  board_rate_limited: 'error',
  board_member_revoked: 'error',
  error: 'error'
}

export function boardFailureGroup(failure: BoardPanelFailure): BoardFailureGroup {
  return BOARD_FAILURE_GROUP[failure]
}

/** Whether this refusal hides everything already on screen (no local handling, no retention). */
export function boardFailureHidesContent(failure: BoardPanelFailure): boolean {
  return boardFailureGroup(failure) !== 'error'
}

/**
 * The presentation cases of §3.1, kept separate from Board closure (`counts.closedAt`) and from
 * request freshness, which are the other two dimensions the design refuses to collapse.
 *
 * `stale` is the only case that keeps a reply on screen after a failure: the retained reply is what
 * the component is allowed to show, with its own observation time, rather than zeros. A refusal of
 * access or an unsupported capability hides content even when an earlier reply exists.
 */
export type BoardPresentation =
  | 'loading'
  | 'disabled'
  | 'denied'
  | 'unsupported'
  | 'failed'
  | 'stale'
  | 'empty'
  | 'posts'

/** Whether this case may render a reply's posts and counters. */
export function boardShowsContent(presentation: BoardPresentation): boolean {
  return presentation === 'posts' || presentation === 'empty' || presentation === 'stale'
}

export function boardPresentation(input: {
  loading: boolean
  failure: BoardPanelFailure | null
  /** A successful reply for this Run is retained in component state (allowed, not authoritative). */
  hasReply: boolean
  /** `counts.postCount` of that reply; only read when `hasReply`. */
  postCount: number | null
}): BoardPresentation {
  if (input.failure) {
    switch (boardFailureGroup(input.failure)) {
      case 'configuration':
        return 'disabled'
      case 'denied':
        return 'denied'
      case 'unsupported':
        return 'unsupported'
      case 'error':
        return input.hasReply ? 'stale' : 'failed'
    }
  }
  if (!input.hasReply) {
    return input.loading ? 'loading' : 'failed'
  }
  return input.postCount === 0 ? 'empty' : 'posts'
}

/** Tone is a UI role (existing status tokens), never a new palette entry. */
export type BoardStatusTone = 'live' | 'pending' | 'stale' | 'error' | 'neutral'

export function boardStatusTone(
  presentation: BoardPresentation,
  closedAt: string | null
): BoardStatusTone {
  switch (presentation) {
    case 'loading':
      return 'pending'
    case 'disabled':
    case 'unsupported':
      return 'neutral'
    case 'denied':
    case 'failed':
      return 'error'
    case 'stale':
      return 'stale'
    case 'empty':
    case 'posts':
      return closedAt ? 'neutral' : 'live'
  }
}

/**
 * How much of a list this view actually holds.
 *
 * `complete` needs both "no cursor left" and "as many rows as the same reply reported": a page that
 * stops short is partial even when `hasMore` is false, and an unreported total is never complete.
 */
export type BoardCoverage = {
  loaded: number
  total: number | null
  hasMore: boolean
  complete: boolean
}

export function boardCoverage(
  loaded: number,
  total: number | null,
  hasMore: boolean
): BoardCoverage {
  return {
    loaded,
    total,
    hasMore,
    complete: !hasMore && total !== null && loaded >= total
  }
}

const BOARD_FAILURE_TEXT: Record<Exclude<BoardPanelFailure, 'error'>, string> = {
  board_disabled:
    'This Run has no shared Board. Board OFF means no Board sharing — it is not an empty Board.',
  board_snapshot_stale: 'That export page belongs to an older snapshot; reload the Board.',
  board_quota_exceeded:
    'The Board refused this read because its access budget is exhausted. Nothing was served.',
  board_rate_limited:
    'The Board rate-limited this read. Nothing was served here, and a retry time is only shown when the host reports one.',
  board_member_revoked: 'That member was revoked: membership ends before the process settles.',
  board_observer_required: 'This caller is an active member, so it may not use the observer view.',
  forbidden: 'This client is not allowed to read orchestration state on that host.',
  unavailable: 'This host does not advertise the Native Board capability.'
}

/**
 * One sentence per refusal, for a notice line.
 *
 * The generic `error` copy goes through `translate` **inside** this function: `translate` must never
 * run at module load time (it would freeze the first language), so it cannot live in the record
 * above.
 */
export function boardFailureCopy(failure: BoardPanelFailure): string {
  if (failure === 'error') {
    return translate(
      'auto.lib.peer.runs.projection.f8a8f0b185',
      'The Board could not be read. What is shown is the last page that did load.'
    )
  }
  return BOARD_FAILURE_TEXT[failure]
}

