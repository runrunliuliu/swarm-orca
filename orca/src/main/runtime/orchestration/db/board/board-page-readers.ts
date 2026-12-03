// Page readers: one ascending `seq > cursor AND seq <= highWater` page, plus one row of lookahead so
// `hasMore` needs no second query. Shared by the Worker list path and the export path, so both traverse
// a Run the same way and a snapshot page cannot mean something different from a live page.
import type Database from '../../../../sqlite/sync-database'
import { ACCESS_COLUMN_LIST, POST_COLUMN_LIST } from './board-rows'
import type { BoardAccessRow, BoardDatabase, BoardPostRow } from './board-types'

export type BoardPostPageQuery = {
  runId: string
  afterSeq: number
  highWater: number
  limit: number
  tag: string | null
  author: string | null
}

export type BoardAccessPageQuery = {
  runId: string
  afterSeq: number
  highWater: number
  limit: number
  reader: string | null
}

export type BoardPage<T> = { rows: T[]; hasMore: boolean }

export function readPostPage(
  db: BoardDatabase,
  query: BoardPostPageQuery
): BoardPage<BoardPostRow> {
  const where = ['run_id = ?', 'seq > ?', 'seq <= ?']
  const params: Database.BindValue[] = [query.runId, query.afterSeq, query.highWater]
  if (query.tag !== null) {
    // Why json_each: tags are a JSON array column, and a LIKE '%tag%' would match substrings.
    where.push('EXISTS (SELECT 1 FROM json_each(tags_json) WHERE json_each.value = ?)')
    params.push(query.tag)
  }
  if (query.author !== null) {
    where.push('author_dispatch_id = ?')
    params.push(query.author)
  }
  const rows = db.db
    .prepare(
      `SELECT ${POST_COLUMN_LIST} FROM orchestration_board_posts
       WHERE ${where.join(' AND ')}
       ORDER BY seq ASC
       LIMIT ?`
    )
    .all(...params, query.limit + 1) as BoardPostRow[]
  return { rows: rows.slice(0, query.limit), hasMore: rows.length > query.limit }
}

export function readAccessPage(
  db: BoardDatabase,
  query: BoardAccessPageQuery
): BoardPage<BoardAccessRow> {
  const where = ['run_id = ?', 'seq > ?', 'seq <= ?']
  const params: Database.BindValue[] = [query.runId, query.afterSeq, query.highWater]
  if (query.reader !== null) {
    where.push('reader_dispatch_id = ?')
    params.push(query.reader)
  }
  const rows = db.db
    .prepare(
      `SELECT ${ACCESS_COLUMN_LIST} FROM orchestration_board_accesses
       WHERE ${where.join(' AND ')}
       ORDER BY seq ASC
       LIMIT ?`
    )
    .all(...params, query.limit + 1) as BoardAccessRow[]
  return { rows: rows.slice(0, query.limit), hasMore: rows.length > query.limit }
}

/** The cursor for the next page: the last returned `seq`, or the caller's cursor when empty. */
export function nextCursorOf<T extends { seq: number }>(rows: T[], cursor: number): number {
  const last = rows.at(-1)
  return last ? last.seq : cursor
}
