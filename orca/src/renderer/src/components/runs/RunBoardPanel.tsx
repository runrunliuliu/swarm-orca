import React from 'react'
import { BOARD_UPDATED_EVENT, boardUpdatedWindowDetail } from '@/lib/board-updated-window-event'
import {
  BOARD_FAILURE_COPY,
  boardFailureKind,
  formatObservedAt,
  type BoardPanelFailure
} from '@/lib/peer-runs-projection'
import type { BoardAccessDescriptorWire, BoardInspectWire } from '@/lib/runs-wire-types'
import { BoardPostBody } from './BoardPostBody'
import { translate } from '@/i18n/i18n'

/**
 * The minimum Board tab (D6, #141; design §3.5B).
 *
 * Read-only for humans: `boardInspect` is the observer path, it appends no access row and stores no
 * receipt, so a human reading the Board can never be counted as a Worker read (`§3.4`), nor consume
 * the bounded mutation ledger. Posts are metadata until one is opened; the body is rendered as
 * untrusted text (`BoardPostBody`).
 *
 * The revision event is a *hint*: it invalidates and the page re-reads. A missed event (or a
 * reconnect) cannot lose posts because nothing here applies a delta.
 */

export type BoardInspectCall = (args: {
  run: string
  cursor?: number
  limit?: number
  post?: string
  accessCursor?: number
  accessLimit?: number
  tag?: string
  author?: string
}) => Promise<BoardInspectWire>

const PAGE_LIMIT = 20
const AUDIT_PAGE_LIMIT = 20

export function RunBoardPanel({
  runId,
  callInspect,
  subscribeToRevision
}: {
  runId: string
  callInspect: BoardInspectCall
  subscribeToRevision?: (runId: string, listener: () => void) => () => void
}): React.JSX.Element {
  const [counts, setCounts] = React.useState<BoardInspectWire['counts'] | null>(null)
  const [posts, setPosts] = React.useState<BoardInspectWire['page']['posts']>([])
  const [nextSince, setNextSince] = React.useState(0)
  const [hasMore, setHasMore] = React.useState(false)
  const [loading, setLoading] = React.useState(false)
  const [loadingMore, setLoadingMore] = React.useState(false)
  const [failure, setFailure] = React.useState<BoardPanelFailure | null>(null)
  const [detail, setDetail] = React.useState<BoardInspectWire['post'] | null>(null)
  const [openPostId, setOpenPostId] = React.useState<string | null>(null)
  const [tag, setTag] = React.useState('')
  const [author, setAuthor] = React.useState('')
  const [auditOpen, setAuditOpen] = React.useState(false)
  const [accesses, setAccesses] = React.useState<BoardAccessDescriptorWire[]>([])
  const [accessNext, setAccessNext] = React.useState(0)
  const [accessHasMore, setAccessHasMore] = React.useState(false)
  const [observedAt, setObservedAt] = React.useState<string | null>(null)

  const filters = React.useMemo(
    () => ({
      ...(tag.trim() ? { tag: tag.trim() } : {}),
      ...(author.trim() ? { author: author.trim() } : {})
    }),
    [author, tag]
  )

  const loadFirstPage = React.useCallback(async () => {
    setLoading(true)
    try {
      const page = await callInspect({ run: runId, limit: PAGE_LIMIT, ...filters })
      setCounts(page.counts)
      setPosts(page.page.posts)
      setNextSince(page.page.nextSince)
      setHasMore(page.page.hasMore)
      setFailure(null)
      setObservedAt(new Date().toISOString())
    } catch (error) {
      setFailure(boardFailureKind(error))
    } finally {
      setLoading(false)
    }
  }, [callInspect, filters, runId])

  React.useEffect(() => {
    setDetail(null)
    setOpenPostId(null)
    setAccesses([])
    setAccessNext(0)
    setAccessHasMore(false)
    void loadFirstPage()
  }, [loadFirstPage])

  React.useEffect(() => {
    if (!subscribeToRevision) {
      return
    }
    // A hint invalidates: re-read the authoritative projection rather than applying a delta.
    return subscribeToRevision(runId, () => {
      void loadFirstPage()
    })
  }, [loadFirstPage, runId, subscribeToRevision])

  const loadMore = React.useCallback(async () => {
    setLoadingMore(true)
    try {
      const page = await callInspect({
        run: runId,
        cursor: nextSince,
        limit: PAGE_LIMIT,
        ...filters
      })
      setPosts((current) => [...current, ...page.page.posts])
      setNextSince(page.page.nextSince)
      setHasMore(page.page.hasMore)
      setFailure(null)
    } catch (error) {
      setFailure(boardFailureKind(error))
    } finally {
      setLoadingMore(false)
    }
  }, [callInspect, filters, nextSince, runId])

  const openPost = React.useCallback(
    async (postId: string) => {
      if (openPostId === postId) {
        setOpenPostId(null)
        setDetail(null)
        return
      }
      setOpenPostId(postId)
      setDetail(null)
      try {
        const page = await callInspect({ run: runId, post: postId })
        setDetail(page.post ?? null)
      } catch (error) {
        setFailure(boardFailureKind(error))
        setOpenPostId(null)
      }
    },
    [callInspect, openPostId, runId]
  )

  const loadAudit = React.useCallback(
    async (cursor: number) => {
      try {
        const page = await callInspect({
          run: runId,
          accessCursor: cursor,
          accessLimit: AUDIT_PAGE_LIMIT
        })
        const next = page.accesses
        if (!next) {
          return
        }
        setAccesses((current) => (cursor === 0 ? next.accesses : [...current, ...next.accesses]))
        setAccessNext(next.nextCursor)
        setAccessHasMore(next.hasMore)
      } catch (error) {
        setFailure(boardFailureKind(error))
      }
    },
    [callInspect, runId]
  )

  return (
    <div className="space-y-3" data-run-board-panel={runId}>
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-[12px] text-muted-foreground">
        <span>
          {counts
            ? translate(
                'components.runs.board.counts',
                '{{value0}} posts · {{value1}} accesses · revision {{value2}}',
                {
                  value0: String(counts.postCount),
                  value1: String(counts.accessCount),
                  value2: String(counts.revision)
                }
              )
            : failure
              ? translate('components.runs.board.countsUnavailable', 'Counters unavailable')
              : translate('components.runs.board.countsPending', 'Reading Board counters…')}
        </span>
        {counts?.closedAt ? (
          <span>
            {translate('components.runs.board.closed', 'Board closed at {{value0}}', {
              value0: formatObservedAt(counts.closedAt)
            })}
          </span>
        ) : null}
        {observedAt ? (
          <span className="ml-auto">
            {translate('components.runs.board.observed', 'observed {{value0}}', {
              value0: formatObservedAt(observedAt)
            })}
          </span>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <input
          aria-label={translate('components.runs.board.filterTag', 'Filter by tag')}
          value={tag}
          onChange={(event) => setTag(event.target.value)}
          placeholder={translate('components.runs.board.filterTag', 'Filter by tag')}
          className="h-7 w-36 rounded-md border border-input bg-input/30 px-2 text-[12px] outline-none focus:border-ring focus:ring-[3px] focus:ring-ring/50"
        />
        <input
          aria-label={translate('components.runs.board.filterAuthor', 'Filter by author Dispatch')}
          value={author}
          onChange={(event) => setAuthor(event.target.value)}
          placeholder={translate('components.runs.board.filterAuthor', 'Filter by author Dispatch')}
          className="h-7 w-52 rounded-md border border-input bg-input/30 px-2 text-[12px] outline-none focus:border-ring focus:ring-[3px] focus:ring-ring/50"
        />
        <button
          type="button"
          className="h-7 rounded-md border border-border/60 px-2 text-[12px] hover:bg-muted/40"
          onClick={() => void loadFirstPage()}
        >
          {translate('components.runs.board.reload', 'Reload')}
        </button>
        <button
          type="button"
          aria-pressed={auditOpen}
          className="h-7 rounded-md border border-border/60 px-2 text-[12px] hover:bg-muted/40"
          onClick={() => {
            const next = !auditOpen
            setAuditOpen(next)
            if (next && accesses.length === 0) {
              void loadAudit(0)
            }
          }}
        >
          {translate('components.runs.board.audit', 'Worker access audit')}
        </button>
      </div>

      {failure ? (
        <p className="rounded-md border border-destructive/40 bg-destructive/5 px-2 py-1.5 text-[12px] text-destructive">
          {BOARD_FAILURE_COPY[failure]}
        </p>
      ) : null}

      {!failure && !loading && posts.length === 0 ? (
        <p className="text-[12px] text-muted-foreground">
          {translate(
            'components.runs.board.empty',
            'No posts yet. An empty list is not the same as a disabled Board.'
          )}
        </p>
      ) : null}

      <ul className="space-y-1" data-run-board-posts="">
        {posts.map((post) => (
          <li key={post.postId} className="rounded-md border border-border/60">
            <button
              type="button"
              className="flex w-full items-baseline gap-2 px-2 py-1.5 text-left"
              aria-expanded={openPostId === post.postId}
              onClick={() => void openPost(post.postId)}
            >
              <span className="w-10 shrink-0 text-right text-[11px] tabular-nums text-muted-foreground">
                #{post.seq}
              </span>
              <span className="min-w-0 flex-1 text-[13px] font-medium">{post.title}</span>
              {post.tags.map((value) => (
                <span
                  key={value}
                  className="rounded bg-muted px-1.5 py-0.5 text-[10.5px] text-muted-foreground"
                >
                  {value}
                </span>
              ))}
              <span className="shrink-0 text-[11px] text-muted-foreground">
                {post.authorDispatchId}
              </span>
              <span className="shrink-0 text-[11px] text-muted-foreground">
                {formatObservedAt(post.createdAt)}
              </span>
            </button>
            {openPostId === post.postId ? (
              <div className="border-t border-border/60 px-3 py-2">
                {detail ? (
                  <>
                    <p className="mb-2 text-[11px] text-muted-foreground">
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
          onClick={() => void loadMore()}
        >
          {translate('components.runs.board.loadMore', 'Load more posts')}
        </button>
      ) : null}

      {auditOpen ? (
        <div className="space-y-1" data-run-board-audit="">
          <p className="text-[11px] font-medium text-muted-foreground">
            {translate(
              'components.runs.board.auditHint',
              'Worker reads only. Opening the Board here never creates one of these rows.'
            )}
          </p>
          {accesses.length === 0 ? (
            <p className="text-[12px] text-muted-foreground">
              {translate('components.runs.board.auditEmpty', 'No logged Worker access yet.')}
            </p>
          ) : (
            <ul className="space-y-0.5">
              {accesses.map((access) => (
                <li
                  key={access.accessId}
                  className="flex gap-2 text-[11.5px] text-muted-foreground"
                >
                  <span className="w-10 shrink-0 text-right tabular-nums">#{access.seq}</span>
                  <span className="w-10 shrink-0">{access.operation}</span>
                  <span className="min-w-0 flex-1 truncate">
                    {access.readerDispatchId} · {access.returnedIds.length}{' '}
                    {translate('auto.components.runs.RunBoardPanel.72b2a1c6a7', 'id(s) ·')}{' '}
                    {access.responseBytes} B
                  </span>
                  <span className="shrink-0">{formatObservedAt(access.createdAt)}</span>
                </li>
              ))}
            </ul>
          )}
          {accessHasMore ? (
            <button
              type="button"
              className="h-7 rounded-md border border-border/60 px-2 text-[12px] hover:bg-muted/40"
              onClick={() => void loadAudit(accessNext)}
            >
              {translate('components.runs.board.loadMoreAudit', 'Load more audit rows')}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

/**
 * The renderer-side subscription to the UI-only revision hint. Kept as a function so a test can
 * drive invalidation without dispatching a DOM event and a component never learns the event shape.
 */
export function createBoardRevisionSubscription(): (
  runId: string,
  listener: () => void
) => () => void {
  return (runId, listener) => {
    const handler = (event: Event): void => {
      const detail = boardUpdatedWindowDetail(event)
      // A detail without a revision is malformed (`null`), and must not be read as "newer".
      if (!detail || detail.runId !== runId) {
        return
      }
      listener()
    }
    window.addEventListener(BOARD_UPDATED_EVENT, handler)
    return () => window.removeEventListener(BOARD_UPDATED_EVENT, handler)
  }
}

/** Default transport for the Board tab, exposed so the Runs page can pass one seam down. */
export function createBoardInspectCall(
  callRpc: <TResult>(method: string, params?: unknown) => Promise<TResult>
): BoardInspectCall {
  return async (args) => callRpc<BoardInspectWire>('orchestration.boardInspect', args)
}
