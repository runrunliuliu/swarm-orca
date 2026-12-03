// Admission rules for a Board write: closed state, revocation fence, frozen quotas, per-worker rate
// window, and the argument bounds of §5.6.
//
// Every function here is called from inside the caller's `BEGIN IMMEDIATE`, before any row is written,
// so a refusal returns to the transaction wrapper and leaves zero rows (the sequence allocation has
// not happened yet). Nothing here writes.
import { OrchestrationError } from '../../orchestration-error'
import { readBoardMemberRevocation } from './board-admin-state'
import { utf8Bytes } from './board-rows'
import { boardRefusal } from './board-types'
import type {
  BoardAdminState,
  BoardAuthorityRef,
  BoardDatabase,
  BoardLimitName,
  BoardLimits
} from './board-types'
import { exposeUtcTimestamp } from '../utc-timestamp'

/** §5.6: a closed Board is inspectable but not writable. */
export function requireOpen(state: BoardAdminState, runId: string): void {
  const closedAt = state.board.closed_at
  if (!closedAt) {
    return
  }
  throw boardRefusal(
    'board_closed',
    `Run ${runId} closed its Board at ${exposeUtcTimestamp(closedAt) ?? closedAt}. A closed Board is inspectable but not writable.`,
    { runId, closedAt: exposeUtcTimestamp(closedAt) ?? closedAt }
  )
}

/**
 * §5.2: the revocation row alone fences the member, checked inside the admission transaction so a
 * revocation committed before that transaction began is never bypassed — including during stop grace,
 * while the Dispatch is still `dispatched`.
 */
export function requireMemberNotRevoked(
  db: BoardDatabase,
  runId: string,
  dispatchId: string
): void {
  const revocation = readBoardMemberRevocation(db, runId, dispatchId)
  if (revocation) {
    throw boardRefusal(
      'board_member_revoked',
      `Dispatch ${dispatchId} was revoked from the Board of Run ${runId}.`,
      { runId, dispatchId, revokedAt: revocation.revoked_at }
    )
  }
}

/**
 * §3.2 "validation prevents dangling Run/dispatch references": the referenced Dispatch must exist and
 * belong to this Run.
 *
 * Checked in code rather than by a foreign key for two reasons that hold whether or not foreign keys are
 * on (they are on: `node:sqlite` defaults them on, the bun driver sets the pragma, and the Board tables'
 * `REFERENCES` clauses are enforced): SQLite cannot add a `REFERENCES` clause to an existing column
 * without rebuilding the table, and a plain reference would still not express what this check needs —
 * that the Dispatch belongs to *this* Run.
 *
 * A foreign-or-dangling id is `board_run_mismatch` and, because this runs before any row is written,
 * it advances no sequence and no `revision`.
 */
export function requireDispatchInRun(db: BoardDatabase, runId: string, dispatchId: string): void {
  const row = db.db
    .prepare('SELECT 1 AS found FROM dispatch_contexts WHERE id = ? AND run_id = ?')
    .get(dispatchId, runId) as { found: number } | undefined
  if (!row) {
    throw boardRefusal(
      'board_run_mismatch',
      `Dispatch ${dispatchId} does not belong to Run ${runId}; a Board row may only name a Dispatch of its own Run.`,
      { runId, dispatchId }
    )
  }
}

export function enforcePostQuota(state: BoardAdminState, bodyBytes: number): void {
  const { board, limits } = state
  if (board.post_count + 1 > limits.maxPosts) {
    throw quotaRefusal(
      'maxPosts',
      limits.maxPosts,
      board.post_count,
      board.post_count + 1,
      board.run_id
    )
  }
  const requested = board.body_bytes_total + bodyBytes
  if (requested > limits.maxBodyBytesTotal) {
    throw quotaRefusal(
      'maxBodyBytesTotal',
      limits.maxBodyBytesTotal,
      board.body_bytes_total,
      requested,
      board.run_id
    )
  }
}

/**
 * The three access bounds, refused independently so the refusal names the bound that actually failed.
 * `rowBytes` is the serialized metadata the row will store (query, returned ids, response descriptor) —
 * never the returned bodies, which is what keeps this bound a storage bound (§5.3).
 */
export function enforceAccessQuota(state: BoardAdminState, rowBytes: number): void {
  const { board, limits } = state
  if (rowBytes > limits.maxAccessRowBytes) {
    throw quotaRefusal(
      'maxAccessRowBytes',
      limits.maxAccessRowBytes,
      rowBytes,
      rowBytes,
      board.run_id
    )
  }
  if (board.access_count + 1 > limits.maxAccessRows) {
    throw quotaRefusal(
      'maxAccessRows',
      limits.maxAccessRows,
      board.access_count,
      board.access_count + 1,
      board.run_id
    )
  }
  const requested = board.access_bytes_total + rowBytes
  if (requested > limits.maxAccessBytes) {
    throw quotaRefusal(
      'maxAccessBytes',
      limits.maxAccessBytes,
      board.access_bytes_total,
      requested,
      board.run_id
    )
  }
}

function quotaRefusal(
  bound: BoardLimitName,
  limit: number,
  used: number,
  requested: number,
  runId: string
): Error {
  return boardRefusal(
    'board_quota_exceeded',
    `The Board of Run ${runId} refuses this write: ${bound} allows ${limit}, ${used} is used and ${requested} was requested.`,
    { runId, bound, limit, used, requested }
  )
}

/**
 * Per-worker rolling window (§5.6: 10 posts / 120 list-read accesses in 60 server seconds).
 *
 * Server time only, and it never resets by reconnecting: the window is a function of the stored
 * `created_at` values, not of a session. Replays do not come through here, so they consume nothing.
 * The refusal carries `retryAt`, the instant the oldest row in the window leaves it.
 */
export function enforceWorkerRate(
  db: BoardDatabase,
  state: BoardAdminState,
  dispatchId: string,
  kind: 'posts' | 'accesses'
): void {
  const table = kind === 'posts' ? 'orchestration_board_posts' : 'orchestration_board_accesses'
  const column = kind === 'posts' ? 'author_dispatch_id' : 'reader_dispatch_id'
  const limit =
    kind === 'posts'
      ? state.limits.maxPostsPerWorkerPerWindow
      : state.limits.maxAccessesPerWorkerPerWindow
  const windowSeconds = state.limits.rateWindowSeconds
  const row = db.db
    .prepare(
      `SELECT COUNT(*) AS count,
              strftime('%Y-%m-%dT%H:%M:%SZ', MIN(created_at), '+' || ? || ' seconds') AS retry_at
       FROM ${table}
       WHERE run_id = ? AND ${column} = ?
         AND created_at >= datetime('now', '-' || ? || ' seconds')`
    )
    .get(String(windowSeconds), state.board.run_id, dispatchId, String(windowSeconds)) as {
    count: number
    retry_at: string | null
  }
  if (row.count < limit) {
    return
  }
  throw boardRefusal(
    'board_rate_limited',
    `Dispatch ${dispatchId} reached ${limit} ${kind} in ${windowSeconds}s on the Board of Run ${state.board.run_id}.`,
    {
      runId: state.board.run_id,
      bound: kind,
      limit,
      used: row.count,
      retryAt: row.retry_at ?? '',
      windowSeconds,
      dispatchId
    }
  )
}

/** §5.6 keeps a caller mistake on the native error envelope instead of minting a Board code. */
export function invalidArgument(message: string): Error {
  return new OrchestrationError('invalid_argument', message)
}

export function requireTitle(raw: string, limits: BoardLimits, runId: string): string {
  if (typeof raw !== 'string') {
    throw invalidArgument('title must be a string')
  }
  const title = raw.trim()
  if (title.length === 0) {
    throw invalidArgument('title must not be empty')
  }
  const bytes = utf8Bytes(title)
  if (bytes > limits.titleMaxBytes) {
    throw quotaRefusal('titleMaxBytes', limits.titleMaxBytes, bytes, bytes, runId)
  }
  return title
}

export function requireBody(raw: string, limits: BoardLimits, runId: string): string {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw invalidArgument('body must not be empty')
  }
  const bytes = utf8Bytes(raw)
  if (bytes > limits.bodyMaxBytes) {
    throw quotaRefusal('bodyMaxBytes', limits.bodyMaxBytes, bytes, bytes, runId)
  }
  return raw
}

export function requireTags(raw: string[], limits: BoardLimits, runId: string): string[] {
  const tags = raw.map((tag) => {
    if (typeof tag !== 'string') {
      throw invalidArgument('tags must be strings')
    }
    const trimmed = tag.trim()
    if (trimmed.length === 0) {
      throw invalidArgument('tags must not be empty')
    }
    const bytes = utf8Bytes(trimmed)
    if (bytes > limits.tagMaxBytes) {
      throw quotaRefusal('tagMaxBytes', limits.tagMaxBytes, bytes, bytes, runId)
    }
    return trimmed
  })
  if (new Set(tags).size !== tags.length) {
    throw invalidArgument('tags must be unique')
  }
  if (tags.length > limits.maxTags) {
    throw quotaRefusal('maxTags', limits.maxTags, tags.length, tags.length, runId)
  }
  return tags
}

export function requireReturnedIds(ids: string[]): void {
  if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string' || id.length === 0)) {
    throw invalidArgument('returnedIds must be non-empty strings')
  }
}

export function requireReason(raw: string): string {
  const reason = typeof raw === 'string' ? raw.trim() : ''
  if (reason.length === 0) {
    throw invalidArgument('a revocation reason is required')
  }
  if (utf8Bytes(reason) > 1024) {
    throw invalidArgument('a revocation reason must not exceed 1024 bytes')
  }
  return reason
}

export function requireAuthority(authority: BoardAuthorityRef): BoardAuthorityRef {
  if (!authority || (authority.role !== 'run_owner' && authority.role !== 'control_plane')) {
    throw invalidArgument('authority.role must be run_owner or control_plane')
  }
  return authority
}

export function normalizeCursor(value: number | undefined, field: string): number {
  if (value === undefined) {
    return 0
  }
  if (!Number.isSafeInteger(value) || value < 0) {
    throw invalidArgument(`${field} must be a non-negative integer`)
  }
  return value
}

/**
 * Page limits come from the Board row: the default when the caller asks for nothing, clamped to the
 * frozen maximum otherwise. Clamping (rather than refusing) keeps a stale client readable while the
 * bound still holds.
 */
export function clampPageLimit(value: number | undefined, limits: BoardLimits): number {
  if (value === undefined || !Number.isSafeInteger(value) || value <= 0) {
    return limits.listDefaultLimit
  }
  return Math.min(value, limits.listMaxLimit)
}
