// Run-scoped Native Board value types (issue #137 / alias D2).
//
// The frozen contract is `swarm/docs/design/peer-swarm-m0-decisions.md` §5.1–§5.7 plus the storage
// shape in `../schema/board-schema.ts`. Row types mirror that schema one-for-one (snake_case); every
// value type the RPC layer hands to a renderer/CLI is camelCase. There is no behaviour in this module
// except `boardRefusal`, which keeps the §5.6 code list and the thrown error in the same file so a
// new refusal code cannot appear without a matching union member.
import { OrchestrationError } from '../../orchestration-error'
import type { OrchestrationDb } from '../orchestration-db'

/** Everything the Board store needs from a database: the raw handle, nothing else. */
export type BoardDatabase = Pick<OrchestrationDb, 'db'>

// ── Rows (mirror ../schema/board-schema.ts) ──

/**
 * The mutable per-Run Board row. `next_post_seq`/`next_access_seq` are the last *allocated* sequence
 * numbers, so a snapshot's high-water mark is exactly the value read here.
 */
export type BoardRow = {
  run_id: string
  created_at: string
  closed_at: string | null
  revision: number
  next_post_seq: number
  next_access_seq: number
  post_count: number
  body_bytes_total: number
  access_count: number
  access_bytes_total: number
  title_max_bytes: number
  body_max_bytes: number
  max_tags: number
  tag_max_bytes: number
  max_posts: number
  max_body_bytes_total: number
  max_access_rows: number
  max_access_bytes: number
  max_access_row_bytes: number
  max_posts_per_worker_per_window: number
  max_accesses_per_worker_per_window: number
  rate_window_seconds: number
  list_default_limit: number
  list_max_limit: number
}

/** The immutable subset of {@link BoardRow}: the quotas frozen by the Run's Board configuration. */
export type BoardLimits = {
  titleMaxBytes: number
  bodyMaxBytes: number
  maxTags: number
  tagMaxBytes: number
  maxPosts: number
  maxBodyBytesTotal: number
  maxAccessRows: number
  maxAccessBytes: number
  maxAccessRowBytes: number
  maxPostsPerWorkerPerWindow: number
  maxAccessesPerWorkerPerWindow: number
  rateWindowSeconds: number
  listDefaultLimit: number
  listMaxLimit: number
}

/** Any quota a `board_quota_exceeded` refusal can name in its `data.bound`. */
export type BoardLimitName = keyof BoardLimits

export type BoardAdminState = {
  /** Raw counters/limits, exactly as stored. */
  board: BoardRow
  /** The same immutable bounds in camelCase, for admission and refusal payloads. */
  limits: BoardLimits
}

export type BoardPostRow = {
  post_id: string
  run_id: string
  seq: number
  author_dispatch_id: string
  author_terminal_id: string
  title: string
  body: string
  tags_json: string
  body_bytes: number
  created_at: string
}

export type BoardAccessRow = {
  access_id: string
  run_id: string
  seq: number
  reader_dispatch_id: string
  reader_terminal_id: string
  operation: string
  query_json: string
  returned_ids_json: string
  response_descriptor_json: string
  response_bytes: number
  created_at: string
}

export type BoardMemberRevocationRow = {
  run_id: string
  dispatch_id: string
  revoked_at: string
  authority_json: string
  reason: string
}

// ── Values ──

/** The verified author/reader of a Board write: the server-side Dispatch and its live terminal. */
export type BoardAuthor = {
  dispatchId: string
  terminalId: string
}

/** Post metadata: what `boardList` pages and `boardInspect` return. Never carries the body. */
export type BoardPostMetadata = {
  postId: string
  runId: string
  seq: number
  authorDispatchId: string
  authorTerminalId: string
  title: string
  tags: string[]
  bodyBytes: number
  createdAt: string
}

/** A full post (`boardRead`, and export pages, which are archive material). */
export type BoardPostDetail = BoardPostMetadata & {
  body: string
}

export type BoardListFilters = {
  tag?: string
  author?: string
}

export type BoardListInput = {
  runId: string
  /** Ascending traversal start: rows with `seq > since`. Defaults to 0. */
  since?: number
  /** Defaults to the Board row's `list_default_limit`, clamped to `list_max_limit`. */
  limit?: number
  tag?: string
  author?: string
}

export type BoardPostListPage = {
  posts: BoardPostMetadata[]
  /** Cursor for the next page: the last returned `seq` (the input `since` when the page is empty). */
  nextSince: number
  hasMore: boolean
  /** Highest post `seq` allocated when this page was read; a later append is outside it. */
  highWater: number
}

export type BoardPostAppendResult = {
  post: BoardPostMetadata
  /** Board revision after the append. */
  revision: number
  /** Posts after the append, for the caller's `orchestration.board.updated` hint. */
  postCount: number
}

export type BoardAccessOperation = 'list' | 'read'

export type BoardListQuery = {
  since: number
  limit: number
  tag: string | null
  author: string | null
}

export type BoardReadQuery = {
  postId: string
}

export type BoardAccessQuery = BoardListQuery | BoardReadQuery

/**
 * The original response descriptor of a `list`/`read`, stored verbatim so a replay reproduces the
 * cursor and high-water marks instead of re-running the query (§5.3).
 */
export type BoardListResponseDescriptor = {
  schemaVersion: 1
  kind: 'list'
  filters: { tag: string | null; author: string | null }
  since: number
  limit: number
  nextSince: number
  hasMore: boolean
  highWater: number
}

export type BoardReadResponseDescriptor = {
  schemaVersion: 1
  kind: 'read'
  postId: string
}

export type BoardAccessResponseDescriptor =
  | BoardListResponseDescriptor
  | BoardReadResponseDescriptor

/** The stored access descriptor: the audit row, never a copy of the returned bodies. */
export type BoardAccessDescriptor = {
  accessId: string
  runId: string
  seq: number
  readerDispatchId: string
  readerTerminalId: string
  operation: BoardAccessOperation
  query: BoardAccessQuery
  returnedIds: string[]
  responseDescriptor: BoardAccessResponseDescriptor
  /** Size of the response the server prepared, as recorded by the caller. Never re-stored. */
  responseBytes: number
  createdAt: string
}

export type BoardAccessAppendResult = {
  access: BoardAccessDescriptor
  revision: number
  accessCount: number
}

/** §5.3 replay: rebuilt from the immutable descriptor plus the referenced posts. */
export type BoardAccessReplay =
  | {
      operation: 'list'
      access: BoardAccessDescriptor
      page: BoardPostListPage
    }
  | {
      operation: 'read'
      access: BoardAccessDescriptor
      post: BoardPostDetail
    }

// ── Snapshots and export ──

export type BoardExportKind = 'posts' | 'accesses'

/**
 * The filters a snapshot traversal is bound to. A page must repeat them exactly (`null` where the
 * filter does not apply to its kind); changing one starts a new traversal, which is why a mismatch is
 * `board_snapshot_stale` rather than a silently different page.
 */
export type BoardSnapshotFilters = {
  tag: string | null
  author: string | null
  reader: string | null
}

export type BoardSnapshotDescriptor = {
  schemaVersion: 1
  runId: string
  /** DDL generation of the database that produced the snapshot; see `boardDatabaseGeneration`. */
  databaseGeneration: string
  filters: BoardSnapshotFilters
  postHighWater: number
  accessHighWater: number
  closedAt: string | null
  maxRevokedAt: string | null
}

export type BoardSnapshot = BoardSnapshotDescriptor & {
  /** Opaque, versioned, integrity-checked reference minted by `createBoardSnapshotRef`. */
  ref: string
}

export type BoardCounts = {
  postCount: number
  bodyBytesTotal: number
  accessCount: number
  accessBytesTotal: number
  revision: number
  closedAt: string | null
}

/** Counts derived *inside* the snapshot's high-water marks, so they describe the snapshot only. */
/** Counts inside the snapshot's bound: posts/accesses by `seq`, revocations by the revocation high-water. */
export type BoardSnapshotCounts = { posts: number; accesses: number; revocations: number }

export type BoardExportPage = {
  snapshot: BoardSnapshot
  kind: BoardExportKind
  /** Full posts (export is archive material); empty for `kind: 'accesses'`. */
  posts: BoardPostDetail[]
  /** Access descriptors only — never the returned bodies; empty for `kind: 'posts'`. */
  accesses: BoardAccessDescriptor[]
  /** Cursor for the next page: the last returned `seq` (the input cursor when the page is empty). */
  nextCursor: number
  hasMore: boolean
  /** Live board counters read in the same transaction (§5.5 inspects the boards row). */
  counts: BoardCounts
  /** The same counters restricted to this snapshot's high-water marks. */
  snapshotCounts: BoardSnapshotCounts
}

export type BoardExportInput = {
  runId: string
  kind: BoardExportKind
  /** Absent on the first page: the store mints the snapshot and returns it with the page. */
  snapshotRef?: string
  cursor?: number
  limit?: number
  filters?: Partial<BoardSnapshotFilters>
}

// ── Caller role, revocation, close ──

export type BoardMemberRole = {
  role: 'member'
  dispatchId: string
  terminalId: string
}

export type BoardObserverRole = {
  role: 'observer'
}

/**
 * Result of the one shared caller predicate (§5.1). `observer` means "no active member Dispatch of
 * this Run proves this caller" — the Run owner and the control-plane operator both resolve here, and
 * it is the same-UID discipline the record documents, not an isolation boundary.
 */
export type BoardCallerRole = BoardMemberRole | BoardObserverRole

/** Who performed a `boardRevokeMember` / `boardClose`; stored for the audit trail. */
export type BoardAuthorityRef = {
  role: 'run_owner' | 'control_plane'
  terminalHandle?: string | null
  paneKey?: string | null
}

export type BoardRevocationResult = {
  revocation: BoardMemberRevocationRow
  revision: number
  /** False when the `(runId, dispatchId)` revocation already existed (idempotent repeat). */
  changed: boolean
}

export type BoardCloseResult = {
  closedAt: string
  revision: number
  /** False when the Board was already closed: the caller reports `effectsApplied: false`. */
  changed: boolean
}

/**
 * The lightweight mutation receipt handed to `recordReceipt` inside the write transaction (§5.3).
 * A `post`/`access` receipt names the row and the new revision; it never contains a body or a
 * returned list, which is what keeps receipt storage bounded by reference size.
 */
export type BoardMutationReceipt =
  | { kind: 'post'; runId: string; revision: number; postId: string; postSeq: number }
  | {
      kind: 'access'
      runId: string
      revision: number
      accessId: string
      accessSeq: number
      operation: BoardAccessOperation
    }
  | { kind: 'revocation'; runId: string; revision: number; dispatchId: string; revokedAt: string }
  | { kind: 'close'; runId: string; revision: number; closedAt: string }

/** Invoked after the rows are written and before `COMMIT`; throwing rolls the whole write back. */
export type BoardReceiptRecorder = (receipt: BoardMutationReceipt) => void

// ── Refusals (§5.6) ──

/**
 * The frozen §5.6 refusal codes.
 *
 * `board_capability_missing` is part of the frozen list but is owned by the RPC/CLI capability
 * advertisement (a mixed-version client): this store never throws it, it only re-exports the name.
 */
export type BoardRefusal =
  | 'board_disabled'
  | 'board_run_mismatch'
  | 'board_closed'
  | 'board_member_revoked'
  | 'board_quota_exceeded'
  | 'board_rate_limited'
  | 'board_snapshot_stale'
  | 'board_observer_required'
  | 'board_replay_unavailable'
  | 'board_capability_missing'

export type BoardQuotaRefusalData = {
  runId: string
  bound: BoardLimitName
  limit: number
  used: number
  requested: number
}

export type BoardRateRefusalData = {
  runId: string
  bound: 'posts' | 'accesses'
  limit: number
  used: number
  /** ISO-8601 instant at which the oldest row in the window leaves it. */
  retryAt: string
  windowSeconds: number
  dispatchId: string
}

/** Every Board refusal is an `OrchestrationError`, so the RPC layer keeps one error envelope. */
export function boardRefusal(
  code: BoardRefusal,
  message: string,
  data?: BoardQuotaRefusalData | BoardRateRefusalData | Record<string, unknown>
): OrchestrationError {
  return new OrchestrationError(code, message, data)
}
