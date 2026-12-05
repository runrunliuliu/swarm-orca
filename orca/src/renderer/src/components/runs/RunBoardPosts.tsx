import React from 'react'
import { boardCoverage } from '@/lib/board-observation'
import { formatObservedAt } from '@/lib/peer-runs-projection'
import type { BoardInspectWire } from '@/lib/runs-wire-types'
import { BoardPostBody } from './BoardPostBody'
import { translate } from '@/i18n/i18n'

/**
 * Posts of the selected Run's Board, metadata first (design §3.2 of `docs/design/runs-page-ui.md`).
 *
 * A page is shown with its coverage: a filtered page with no rows says "No posts match this filter",
 * not "No posts yet", and an incomplete page never claims to be the whole Board or the newest post.
 * A body is fetched only when its row is opened, and it is rendered as untrusted text by
 * `BoardPostBody`. The `list`/`read` audit and the counters live in the panel, not here.
 */
export function RunBoardPosts({
  posts,
  postCount,
  filtersActive,
  stale,
  openPostId,
  detail,
  detailFailure,
  hasMore,
  loadingMore,
  onOpenPost,
  onLoadMore
}: {
  posts: BoardInspectWire['page']['posts']
  /** `counts.postCount` of the same reply: the Board total, not the filtered total. */
  postCount: number
  filtersActive: boolean
  stale: boolean
  openPostId: string | null
  detail: BoardInspectWire['post'] | null
  detailFailure: string | null
  hasMore: boolean
  loadingMore: boolean
  onOpenPost: (postId: string) => void
  onLoadMore: () => void
}): React.JSX.Element {
  const coverage = boardCoverage(posts.length, postCount, hasMore)
  return (
    <>
      {posts.length > 0 ? (
        <p className="text-[11px] text-muted-foreground" data-run-board-post-coverage="">
          {filtersActive
            ? translate(
                'components.runs.board.coverageFiltered',
                '{{value0}} matching posts · {{value1}} on this Board in total · ascending sequence',
                {
                  value0: String(coverage.loaded),
                  value1: String(coverage.total ?? '?')
                }
              )
            : coverage.complete
              ? translate(
                  'components.runs.board.coverageComplete',
                  '{{value0}} posts · ascending sequence · complete page',
                  { value0: String(coverage.loaded) }
                )
              : translate(
                  'components.runs.board.coveragePartial',
                  '{{value0}} of {{value1}} posts loaded · ascending sequence, not a "latest post" claim',
                  {
                    value0: String(coverage.loaded),
                    value1: String(coverage.total ?? '?')
                  }
                )}
          {stale ? ` · ${translate('components.runs.board.coverageStale', 'stale')}` : ''}
        </p>
      ) : null}

      {posts.length === 0 ? (
        <div
          className="rounded-md border border-dashed border-border/60 px-3 py-4 text-center"
          data-run-board-empty=""
        >
          <h3 className="text-[13px] font-medium">
            {filtersActive
              ? translate('components.runs.board.noMatchTitle', 'No posts match this filter')
              : translate('components.runs.board.emptyTitle', 'No posts yet')}
          </h3>
          <p className="mx-auto mt-1 max-w-[60ch] text-[12px] text-muted-foreground">
            {filtersActive
              ? translate(
                  'components.runs.board.noMatchCopy',
                  'A filter that matches no loaded post is not an empty Board. Clear the filter to see the posts it hid.'
                )
              : translate(
                  'components.runs.board.emptyCopy',
                  'The successful Board reply reports zero posts. No readership ratio is inferred.'
                )}
          </p>
        </div>
      ) : null}

      <ul className="space-y-1" data-run-board-posts="">
        {posts.map((post) => (
          <li key={post.postId} className="rounded-md border border-border/60">
            <button
              type="button"
              className="flex w-full flex-wrap items-baseline gap-x-2 gap-y-0.5 px-2 py-1.5 text-left focus:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
              aria-expanded={openPostId === post.postId}
              onClick={() => onOpenPost(post.postId)}
            >
              <span className="w-10 shrink-0 text-right text-[11px] tabular-nums text-muted-foreground">
                #{post.seq}
              </span>
              <span className="min-w-0 shrink grow basis-56 text-[13px] font-medium">
                {post.title}
              </span>
              {post.tags.map((value) => (
                <span
                  key={value}
                  className="rounded bg-muted px-1.5 py-0.5 text-[10.5px] text-muted-foreground"
                >
                  {value}
                </span>
              ))}
              <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
                {post.authorDispatchId}
              </span>
              <span className="shrink-0 text-[11px] text-muted-foreground">
                {formatObservedAt(post.createdAt)}
              </span>
            </button>
            {openPostId === post.postId ? (
              <div className="border-t border-border/60 px-3 py-2">
                {detailFailure ? (
                  <p className="text-[12px] text-destructive">
                    {translate(
                      'components.runs.board.postFailed',
                      'The body could not be read ({{value0}}). Only the metadata above is known.',
                      { value0: detailFailure }
                    )}
                  </p>
                ) : detail ? (
                  <>
                    <p className="mb-2 font-mono text-[11px] text-muted-foreground">
                      {translate(
                        'components.runs.board.postMeta',
                        'post {{value0}} · {{value1}} bytes · {{value2}}',
                        {
                          value0: detail.postId,
                          value1: String(detail.bodyBytes),
                          value2: detail.authorTerminalId
                        }
                      )}
                    </p>
                    <BoardPostBody body={detail.body} />
                  </>
                ) : (
                  <p className="text-[12px] text-muted-foreground">
                    {translate('components.runs.board.postLoading', 'Reading the post…')}
                  </p>
                )}
              </div>
            ) : null}
          </li>
        ))}
      </ul>

      {hasMore ? (
        <button
          type="button"
          disabled={loadingMore}
          className="h-7 rounded-md border border-border/60 px-2 text-[12px] hover:bg-muted/40 disabled:opacity-50"
          onClick={onLoadMore}
        >
          {translate('components.runs.board.loadMore', 'Load more posts')}
        </button>
      ) : null}
    </>
  )
}
