// Snapshot-bound export pages (§5.5) and the inspection counters.
//
// An export never writes: it reads one consistent snapshot of the Board's high-water marks in a single
// read transaction, then serves each page inside that snapshot's bounds. That is why later appends,
// revocations and close cannot leak into a traversal that already started, and why export creates no
// Worker access row and is not blocked by the Worker quota.
import type Database from '../../../../sqlite/sync-database'
import { assertBoardEnabled } from './board-admin-state'
import { clampPageLimit, normalizeCursor } from './board-admission'
import { nextCursorOf, readAccessPage, readPostPage } from './board-page-readers'
import { exposeAccessRow, postDetailOf } from './board-rows'
import {
  boardDatabaseGeneration,
  createBoardSnapshotRef,
  readBoardSnapshotRef
} from './board-snapshot'
import { boardRefusal } from './board-types'
import type {
  BoardAccessDescriptor,
  BoardCounts,
  BoardDatabase,
  BoardExportInput,
  BoardExportPage,
  BoardPostDetail,
  BoardRow,
  BoardSnapshot,
  BoardSnapshotCounts,
  BoardSnapshotDescriptor,
  BoardSnapshotFilters
} from './board-types'
import {
  commitLifecycleWriteTransaction,
  rollbackLifecycleWriteTransaction
} from '../lifecycle-transition'
import { exposeUtcTimestamp } from '../utc-timestamp'

/**
 * One snapshot-bound export page.
 *
 * The first page (no `snapshotRef`) mints the snapshot from a single read transaction — post
 * high-water, access high-water, closed state, revocation high-water — and returns it with the page.
 * Every later page re-presents the same reference; a reference of another Run, another database
 * generation or another filter set is `board_snapshot_stale`, never a silently different page.
 */
export function boardExportPage(db: BoardDatabase, input: BoardExportInput): BoardExportPage {
  const state = assertBoardEnabled(db, input.runId)
  const filters: BoardSnapshotFilters = {
    tag: input.filters?.tag ?? null,
    author: input.filters?.author ?? null,
    reader: input.filters?.reader ?? null
  }
  const cursor = normalizeCursor(input.cursor, 'cursor')
  const limit = clampPageLimit(input.limit, state.limits)
  const transaction = beginBoardReadTransaction(db.db, 'board_export_page')
  try {
    const board = assertBoardEnabled(db, input.runId)
    const snapshot = input.snapshotRef
      ? bindBoardSnapshot(db, input.runId, input.snapshotRef, filters)
      : mintBoardSnapshot(db, board.board, filters)
    const snapshotCounts = snapshotCountsOf(db, input.runId, snapshot)
    if (input.kind === 'posts') {
      const page = readPostPage(db, {
        runId: input.runId,
        afterSeq: cursor,
        highWater: snapshot.postHighWater,
        limit,
        tag: filters.tag,
        author: filters.author
      })
      const result: BoardExportPage = {
        snapshot,
        kind: 'posts',
        posts: page.rows.map(postDetailOf),
        accesses: [] as BoardAccessDescriptor[],
        nextCursor: nextCursorOf(page.rows, cursor),
        hasMore: page.hasMore,
        counts: countsOf(board.board),
        snapshotCounts
      }
      commitLifecycleWriteTransaction(db.db, transaction)
      return result
    }
    const page = readAccessPage(db, {
      runId: input.runId,
      afterSeq: cursor,
      highWater: snapshot.accessHighWater,
      limit,
      reader: filters.reader
    })
    const result: BoardExportPage = {
      snapshot,
      kind: 'accesses',
      posts: [] as BoardPostDetail[],
      accesses: page.rows.map(exposeAccessRow),
      nextCursor: nextCursorOf(page.rows, cursor),
      hasMore: page.hasMore,
      counts: countsOf(board.board),
      snapshotCounts
    }
    commitLifecycleWriteTransaction(db.db, transaction)
    return result
  } catch (error) {
    rollbackLifecycleWriteTransaction(db.db, transaction)
    throw error
  }
}

/** Inspection counters: the mutable boards row only, never derived from an event stream (§5.7). */
export function boardCounts(db: BoardDatabase, runId: string): BoardCounts {
  return countsOf(assertBoardEnabled(db, runId).board)
}

function countsOf(board: BoardRow): BoardCounts {
  return {
    postCount: board.post_count,
    bodyBytesTotal: board.body_bytes_total,
    accessCount: board.access_count,
    accessBytesTotal: board.access_bytes_total,
    revision: board.revision,
    closedAt: board.closed_at ? (exposeUtcTimestamp(board.closed_at) ?? board.closed_at) : null
  }
}

/** Take the snapshot: the four high-water marks plus closed state, all from one read transaction. */
function mintBoardSnapshot(
  db: BoardDatabase,
  board: BoardRow,
  filters: BoardSnapshotFilters
): BoardSnapshot {
  const revocation = db.db
    .prepare(
      'SELECT MAX(revoked_at) AS max_revoked_at FROM orchestration_board_member_revocations WHERE run_id = ?'
    )
    .get(board.run_id) as { max_revoked_at: string | null } | undefined
  // Why expose the timestamps: a snapshot is a public value (an export page), so it carries the same
  // UTC-labelled instants as `boardCounts`/post metadata rather than SQLite's zone-less storage form.
  const descriptor: BoardSnapshotDescriptor = {
    schemaVersion: 1,
    runId: board.run_id,
    databaseGeneration: boardDatabaseGeneration(db),
    filters,
    postHighWater: board.next_post_seq,
    accessHighWater: board.next_access_seq,
    closedAt: board.closed_at ? (exposeUtcTimestamp(board.closed_at) ?? board.closed_at) : null,
    maxRevokedAt: revocation?.max_revoked_at
      ? (exposeUtcTimestamp(revocation.max_revoked_at) ?? revocation.max_revoked_at)
      : null
  }
  return { ...descriptor, ref: createBoardSnapshotRef(descriptor) }
}

/**
 * Re-present a snapshot: integrity first (malformed/edited is stale), then Run, database generation
 * and filters. Anything that would page a different traversal is refused rather than reinterpreted.
 */
function bindBoardSnapshot(
  db: BoardDatabase,
  runId: string,
  ref: string,
  filters: BoardSnapshotFilters
): BoardSnapshot {
  const descriptor = readBoardSnapshotRef(ref)
  if (descriptor.runId !== runId) {
    throw staleSnapshot(runId, 'the reference belongs to another Run')
  }
  const generation = boardDatabaseGeneration(db)
  if (descriptor.databaseGeneration !== generation) {
    throw staleSnapshot(runId, `the database generation moved (${descriptor.databaseGeneration})`)
  }
  if (
    descriptor.filters.tag !== filters.tag ||
    descriptor.filters.author !== filters.author ||
    descriptor.filters.reader !== filters.reader
  ) {
    throw staleSnapshot(runId, 'the page filters differ from the snapshot filters')
  }
  return { ...descriptor, ref }
}

function staleSnapshot(runId: string, reason: string): Error {
  return boardRefusal(
    'board_snapshot_stale',
    `The Board snapshot for Run ${runId} is stale: ${reason}. Start a new export traversal.`,
    { runId, reason }
  )
}

function snapshotCountsOf(
  db: BoardDatabase,
  runId: string,
  snapshot: BoardSnapshot
): BoardSnapshotCounts {
  const posts = db.db
    .prepare(
      'SELECT COUNT(*) AS count FROM orchestration_board_posts WHERE run_id = ? AND seq <= ?'
    )
    .get(runId, snapshot.postHighWater) as { count: number }
  const accesses = db.db
    .prepare(
      'SELECT COUNT(*) AS count FROM orchestration_board_accesses WHERE run_id = ? AND seq <= ?'
    )
    .get(runId, snapshot.accessHighWater) as { count: number }
  // The revocation half of the snapshot (§5.5, acceptance bullet 6): revocations are the one Board row
  // with no sequence, so `maxRevokedAt` — taken in the same read transaction as the two high-waters — is
  // their bound. A snapshot with no revocation yet carries `null`, which counts zero.
  //
  // Granularity, stated: `revoked_at` is `datetime('now')`, i.e. second resolution, so a revocation that
  // commits in the same second *after* the snapshot would also satisfy `<= maxRevokedAt`. A reader that
  // needs "exactly the revocations this snapshot observed" must treat the same second as ambiguous; the
  // close and append halves of the same bullet are exact (they have sequence numbers).
  const revocations =
    snapshot.maxRevokedAt === null
      ? { count: 0 }
      : (db.db
          .prepare(
            'SELECT COUNT(*) AS count FROM orchestration_board_member_revocations WHERE run_id = ? AND revoked_at <= ?'
          )
          .get(runId, snapshot.maxRevokedAt) as { count: number })
  return { posts: posts.count, accesses: accesses.count, revocations: revocations.count }
}

/**
 * A read transaction: all statements of one page see the same database state.
 *
 * `BEGIN` (deferred) rather than `BEGIN IMMEDIATE`: a reader must never take the write lock, so an
 * export cannot block a Worker append. Inside a caller's transaction it becomes a savepoint.
 */
function beginBoardReadTransaction(
  db: Database.Database,
  savepoint: string
): { savepoint: string | null } {
  if (!/^[a-z][a-z0-9_]*$/.test(savepoint)) {
    throw new Error(`Invalid Board savepoint: ${savepoint}`)
  }
  const nested = db.isTransaction
  db.exec(nested ? `SAVEPOINT ${savepoint}` : 'BEGIN')
  return { savepoint: nested ? savepoint : null }
}
