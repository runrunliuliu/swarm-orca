// Row projections and value shaping for the Board store.
//
// `SyncDatabase` refuses to cache any `SELECT *` (node:sqlite can build the first row after a schema
// change from stale column names), so every Board projection is spelled out and pinned against its
// row type twice: `satisfies` plus the exhaustiveness assertion below, exactly as
// `../row-column-lists.ts` does for the older tables. `board-schema.ts` is frozen; this file is where a
// schema/type drift becomes a compile error instead of a silently missing column.
import { selectColumns } from '../row-column-lists'
import { exposeUtcTimestamp } from '../utc-timestamp'
import type {
  BoardAccessDescriptor,
  BoardAccessQuery,
  BoardAccessResponseDescriptor,
  BoardAccessRow,
  BoardMemberRevocationRow,
  BoardPostDetail,
  BoardPostMetadata,
  BoardPostRow,
  BoardRow
} from './board-types'

const BOARD_COLUMNS = [
  'run_id',
  'created_at',
  'closed_at',
  'revision',
  'next_post_seq',
  'next_access_seq',
  'post_count',
  'body_bytes_total',
  'access_count',
  'access_bytes_total',
  'title_max_bytes',
  'body_max_bytes',
  'max_tags',
  'tag_max_bytes',
  'max_posts',
  'max_body_bytes_total',
  'max_access_rows',
  'max_access_bytes',
  'max_access_row_bytes',
  'max_posts_per_worker_per_window',
  'max_accesses_per_worker_per_window',
  'rate_window_seconds',
  'list_default_limit',
  'list_max_limit'
] as const satisfies readonly (keyof BoardRow)[]

const POST_COLUMNS = [
  'post_id',
  'run_id',
  'seq',
  'author_dispatch_id',
  'author_terminal_id',
  'title',
  'body',
  'tags_json',
  'body_bytes',
  'created_at'
] as const satisfies readonly (keyof BoardPostRow)[]

const ACCESS_COLUMNS = [
  'access_id',
  'run_id',
  'seq',
  'reader_dispatch_id',
  'reader_terminal_id',
  'operation',
  'query_json',
  'returned_ids_json',
  'response_descriptor_json',
  'response_bytes',
  'created_at'
] as const satisfies readonly (keyof BoardAccessRow)[]

const REVOCATION_COLUMNS = [
  'run_id',
  'dispatch_id',
  'revoked_at',
  'authority_json',
  'reason'
] as const satisfies readonly (keyof BoardMemberRevocationRow)[]

// Compile check: a schema column added without its projection here must fail the build.
type UnprojectedBoardColumn = Exclude<keyof BoardRow, (typeof BOARD_COLUMNS)[number]>
type UnprojectedPostColumn = Exclude<keyof BoardPostRow, (typeof POST_COLUMNS)[number]>
type UnprojectedAccessColumn = Exclude<keyof BoardAccessRow, (typeof ACCESS_COLUMNS)[number]>
type UnprojectedRevocationColumn = Exclude<
  keyof BoardMemberRevocationRow,
  (typeof REVOCATION_COLUMNS)[number]
>
const assertEveryBoardColumnProjected: [
  UnprojectedBoardColumn extends never ? true : never,
  UnprojectedPostColumn extends never ? true : never,
  UnprojectedAccessColumn extends never ? true : never,
  UnprojectedRevocationColumn extends never ? true : never
] = [true, true, true, true]
void assertEveryBoardColumnProjected

export const BOARD_COLUMN_LIST = selectColumns(BOARD_COLUMNS)
export const POST_COLUMN_LIST = selectColumns(POST_COLUMNS)
export const ACCESS_COLUMN_LIST = selectColumns(ACCESS_COLUMNS)
export const REVOCATION_COLUMN_LIST = selectColumns(REVOCATION_COLUMNS)

/** A stored post as metadata: everything but the body. */
export function postMetadataOf(row: BoardPostRow): BoardPostMetadata {
  return {
    postId: row.post_id,
    runId: row.run_id,
    seq: row.seq,
    authorDispatchId: row.author_dispatch_id,
    authorTerminalId: row.author_terminal_id,
    title: row.title,
    tags: parseStringArray(row.tags_json),
    bodyBytes: row.body_bytes,
    createdAt: exposeUtcTimestamp(row.created_at) ?? row.created_at
  }
}

export function postDetailOf(row: BoardPostRow): BoardPostDetail {
  return { ...postMetadataOf(row), body: row.body }
}

/** A stored access row as its descriptor: the audit record, never a copy of the returned bodies. */
export function exposeAccessRow(row: BoardAccessRow): BoardAccessDescriptor {
  return {
    accessId: row.access_id,
    runId: row.run_id,
    seq: row.seq,
    readerDispatchId: row.reader_dispatch_id,
    readerTerminalId: row.reader_terminal_id,
    operation: row.operation === 'read' ? 'read' : 'list',
    query: JSON.parse(row.query_json) as BoardAccessQuery,
    returnedIds: parseStringArray(row.returned_ids_json),
    responseDescriptor: JSON.parse(row.response_descriptor_json) as BoardAccessResponseDescriptor,
    responseBytes: row.response_bytes,
    createdAt: exposeUtcTimestamp(row.created_at) ?? row.created_at
  }
}

function parseStringArray(json: string): string[] {
  const parsed: unknown = JSON.parse(json)
  return Array.isArray(parsed)
    ? parsed.filter((value): value is string => typeof value === 'string')
    : []
}

/** UTF-8 byte length: every string bound in §5.6 is a byte bound, not a character count. */
export function utf8Bytes(value: string): number {
  return Buffer.byteLength(value, 'utf8')
}
