// Raw seeding for the Board store's tests. Not production code.
//
// Two properties of the frozen schema cannot be produced through the store and are exactly what some
// tests need: a row whose `created_at` is older than the rate window (the per-worker window is rolling,
// P2-6) and a page longer than the default page size (the page bounds are frozen at 50/200, P1-1's
// verified-record rule forbids shrinking them for a test). Both are INSERTs, which the immutability
// triggers do not cover — the schema forbids UPDATE and DELETE, not append.
import type { OrchestrationDb } from '../orchestration-db'

const SEED_BODY = 'seed'
const SEED_TERMINAL = 'term_seed'

export type SeedPostsOptions = {
  dispatchId: string
  /** SQLite `datetime(...)` expression or literal; the default is "now". */
  createdAt?: string
  body?: string
}

/** Append `count` posts to the store's tables, then move the counters and sequences to match. */
export function seedBoardPosts(
  db: OrchestrationDb,
  runId: string,
  count: number,
  options: SeedPostsOptions
): string[] {
  const body = options.body ?? SEED_BODY
  const createdAt = options.createdAt ?? "datetime('now')"
  const insert = db.db.prepare(
    `INSERT INTO orchestration_board_posts (
       post_id, run_id, seq, author_dispatch_id, author_terminal_id,
       title, body, tags_json, body_bytes, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, '[]', ?, ${createdAt})`
  )
  const start = readCounter(db, runId, 'next_post_seq')
  const ids: string[] = []
  for (let index = 1; index <= count; index += 1) {
    const postId = `bpost_seed_${start + index}`
    insert.run(
      postId,
      runId,
      start + index,
      options.dispatchId,
      SEED_TERMINAL,
      `seed ${start + index}`,
      body,
      Buffer.byteLength(body, 'utf8')
    )
    ids.push(postId)
  }
  advanceCounters(db, runId, {
    next_post_seq: start + count,
    post_count: readCounter(db, runId, 'post_count') + count,
    body_bytes_total:
      readCounter(db, runId, 'body_bytes_total') + count * Buffer.byteLength(body, 'utf8')
  })
  return ids
}

/** Append `count` access rows (descriptor metadata only), then move the counters and sequence. */
export function seedBoardAccesses(
  db: OrchestrationDb,
  runId: string,
  count: number,
  options: { readerDispatchId: string; createdAt?: string }
): string[] {
  const createdAt = options.createdAt ?? "datetime('now')"
  const insert = db.db.prepare(
    `INSERT INTO orchestration_board_accesses (
       access_id, run_id, seq, reader_dispatch_id, reader_terminal_id, operation,
       query_json, returned_ids_json, response_descriptor_json, response_bytes, created_at
     ) VALUES (?, ?, ?, ?, ?, 'list', ?, '[]', ?, 0, ${createdAt})`
  )
  const start = readCounter(db, runId, 'next_access_seq')
  const ids: string[] = []
  for (let index = 1; index <= count; index += 1) {
    const accessId = `bacc_seed_${start + index}`
    insert.run(
      accessId,
      runId,
      start + index,
      options.readerDispatchId,
      SEED_TERMINAL,
      JSON.stringify({ since: 0, limit: 50, tag: null, author: null }),
      JSON.stringify({
        schemaVersion: 1,
        kind: 'list',
        filters: { tag: null, author: null },
        since: 0,
        limit: 50,
        nextSince: 0,
        hasMore: false,
        highWater: 0
      })
    )
    ids.push(accessId)
  }
  advanceCounters(db, runId, {
    next_access_seq: start + count,
    access_count: readCounter(db, runId, 'access_count') + count
  })
  return ids
}

/** Move the mutable half of the Board row (counters, sequences, `closed_at`) — never a quota column. */
export function advanceCounters(
  db: OrchestrationDb,
  runId: string,
  counters: {
    next_post_seq?: number
    next_access_seq?: number
    post_count?: number
    body_bytes_total?: number
    access_count?: number
    access_bytes_total?: number
    revision?: number
  }
): void {
  const columns = Object.keys(counters) as (keyof typeof counters)[]
  const assignments = columns.map((column) => `${column} = ?`).join(', ')
  db.db
    .prepare(`UPDATE orchestration_boards SET ${assignments} WHERE run_id = ?`)
    .run(...columns.map((column) => counters[column] as number), runId)
}

export function readCounter(
  db: OrchestrationDb,
  runId: string,
  column:
    | 'next_post_seq'
    | 'next_access_seq'
    | 'post_count'
    | 'body_bytes_total'
    | 'access_count'
    | 'access_bytes_total'
    | 'revision'
): number {
  const row = db.db
    .prepare(`SELECT ${column} AS value FROM orchestration_boards WHERE run_id = ?`)
    .get(runId) as { value: number }
  return row.value
}
