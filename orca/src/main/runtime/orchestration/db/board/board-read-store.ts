// Read primitives that never write: the membership-metadata page and one full post.
import { assertBoardEnabled } from './board-admin-state'
import { clampPageLimit, normalizeCursor } from './board-admission'
import { nextCursorOf, readPostPage } from './board-page-readers'
import { postDetailOf, postMetadataOf } from './board-rows'
import { POST_COLUMN_LIST } from './board-rows'
import { boardRefusal } from './board-types'
import type {
  BoardDatabase,
  BoardListInput,
  BoardPostDetail,
  BoardPostListPage,
  BoardPostRow
} from './board-types'

/**
 * Metadata page, ascending by `seq > since`. No body: `boardList` returns identifiers, sequence, title,
 * author, tags, size and time, and the audit row that records it is the RPC layer's call to
 * `appendBoardAccess` — this function never writes.
 *
 * A closed Board is still readable here: §3.4 keeps a finalized Board inspectable. The refusal for a
 * former member belongs to the audit mutation, not to this read primitive.
 */
export function listBoardPosts(db: BoardDatabase, input: BoardListInput): BoardPostListPage {
  const state = assertBoardEnabled(db, input.runId)
  const since = normalizeCursor(input.since, 'since')
  const limit = clampPageLimit(input.limit, state.limits)
  const page = readPostPage(db, {
    runId: input.runId,
    afterSeq: since,
    highWater: state.board.next_post_seq,
    limit,
    tag: input.tag ?? null,
    author: input.author ?? null
  })
  return {
    posts: page.rows.map(postMetadataOf),
    nextSince: nextCursorOf(page.rows, since),
    hasMore: page.hasMore,
    highWater: state.board.next_post_seq
  }
}

/**
 * One full post, in this Run only.
 *
 * A post of another Run and a post that does not exist are refused identically
 * (`board_run_mismatch`): every lookup joins on both Run and identity, and a caller must not learn
 * which of the two it hit.
 */
export function readBoardPost(db: BoardDatabase, runId: string, postId: string): BoardPostDetail {
  assertBoardEnabled(db, runId)
  const row = db.db
    .prepare(
      `SELECT ${POST_COLUMN_LIST} FROM orchestration_board_posts WHERE run_id = ? AND post_id = ?`
    )
    .get(runId, postId) as BoardPostRow | undefined
  if (!row) {
    throw boardRefusal('board_run_mismatch', `Post ${postId} does not belong to Run ${runId}.`, {
      runId,
      postId
    })
  }
  return postDetailOf(row)
}
