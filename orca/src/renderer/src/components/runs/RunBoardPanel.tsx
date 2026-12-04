import React from 'react'
import {
  boardFailureHidesContent,
  boardFailureKind,
  boardPresentation,
  boardShowsContent,
  type BoardPanelFailure,
  type BoardPresentation
} from '@/lib/board-observation'
import type { BoardAccessDescriptorWire, BoardInspectWire } from '@/lib/runs-wire-types'
import { boardStatusChipClass, boardStatusLabel } from './board-status-label'
import { RunBoardAudit } from './RunBoardAudit'
import { RunBoardPosts } from './RunBoardPosts'
import { RunBoardSummary } from './RunBoardSummary'
import { translate } from '@/i18n/i18n'

/**
 * The selected Run's Board, observed (§2–§3 of `docs/design/runs-page-ui.md`, issue #192).
 *
 * Read-only for humans: `boardInspect` is the observer path, it appends no access row and stores no
 * receipt, so a human reading the Board can never be counted as a Worker read (`§3.4`), nor consume
 * the bounded mutation ledger. Posts are metadata until one is opened; the body is rendered as
 * untrusted text (`BoardPostBody`).
 *
 * This module owns the request lifecycle only: one generation token per read, a retained reply that a
 * transport failure never zeroes, and separate failure slots for the main read, a post body and the
 * audit. The three presentation dimensions live in `lib/board-observation`; the summary, the post
 * list and the audit are presentational siblings so a failed audit page cannot blank the posts.
 *
 * One rule is deliberately not local: a **refusal** (configuration off, access denied, capability
 * missing) hides the whole Board on every path — main page, post body, audit page — because content
 * served under a permission this caller no longer has must not stay on screen, and a reply still in
 * flight must not revive it. Only a transport failure is handled where it happens.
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

/** The summary the Runs rail and the tab row may show for this selection. */
export type BoardObservation = {
  runId: string
  presentation: BoardPresentation
  /** Posts in the retained reply, or `null` when this view is not showing one. */
  postCount: number | null
  stale: boolean
  observedAt: string | null
  closedAt: string | null
}

const PAGE_LIMIT = 20
const AUDIT_PAGE_LIMIT = 20

/** One successful `boardInspect` reply, kept so a later failure can be shown as stale, not zero. */
type BoardReply = {
  counts: BoardInspectWire['counts']
  posts: BoardInspectWire['page']['posts']
  nextSince: number
  hasMore: boolean
  /** Client time of this reply. A failed attempt never advances it. */
  observedAt: string
}

export function RunBoardPanel({
  runId,
  callInspect,
  subscribeToRevision,
  onObservation
}: {
  runId: string
  callInspect: BoardInspectCall
  subscribeToRevision?: (runId: string, listener: () => void) => () => void
  onObservation?: (observation: BoardObservation) => void
}): React.JSX.Element {
  const [reply, setReply] = React.useState<BoardReply | null>(null)
  const [loading, setLoading] = React.useState(false)
  const [loadingMore, setLoadingMore] = React.useState(false)
  const [failure, setFailure] = React.useState<BoardPanelFailure | null>(null)
  const [detail, setDetail] = React.useState<BoardInspectWire['post'] | null>(null)
  const [detailFailure, setDetailFailure] = React.useState<string | null>(null)
  const [openPostId, setOpenPostId] = React.useState<string | null>(null)
  const [tag, setTag] = React.useState('')
  const [author, setAuthor] = React.useState('')
  const [auditOpen, setAuditOpen] = React.useState(false)
  const [accesses, setAccesses] = React.useState<BoardAccessDescriptorWire[]>([])
  const [accessNext, setAccessNext] = React.useState(0)
  const [accessHasMore, setAccessHasMore] = React.useState(false)
  const [auditLoading, setAuditLoading] = React.useState(false)
  const [auditFailure, setAuditFailure] = React.useState<string | null>(null)

  // One token per read: a reply that belonged to an older Run/filter/reload is never applied.
  const generation = React.useRef(0)
  const openPostRef = React.useRef<string | null>(null)
  // Read from request callbacks, so opening the audit never re-creates `loadFirstPage`.
  const auditOpenRef = React.useRef(auditOpen)
  auditOpenRef.current = auditOpen

  const filters = React.useMemo(
    () => ({
      ...(tag.trim() ? { tag: tag.trim() } : {}),
      ...(author.trim() ? { author: author.trim() } : {})
    }),
    [author, tag]
  )
  const filtersActive = Object.keys(filters).length > 0

  const closePost = React.useCallback(() => {
    openPostRef.current = null
    setOpenPostId(null)
    setDetail(null)
    setDetailFailure(null)
  }, [])

  /**
   * Record a refusal that hides the whole Board: configuration, access denial, missing capability.
   *
   * The retained reply, the audit rows and the open body all go, because they were served under a
   * permission this caller no longer has. Bumping the generation drops every reply still in flight —
   * an older *successful* answer must not revive hidden content — and clearing the loading flags here
   * is what keeps a superseded request's skipped `finally` from leaving a button stuck disabled.
   */
  const recordRefusal = React.useCallback(
    (kind: BoardPanelFailure) => {
      generation.current += 1
      setFailure(kind)
      setReply(null)
      setLoading(false)
      setLoadingMore(false)
      setAccesses([])
      setAccessNext(0)
      setAccessHasMore(false)
      setAuditLoading(false)
      setAuditFailure(null)
      closePost()
    },
    [closePost]
  )

  /** A transport failure stays where it happened: a failed body or audit page is not a refusal. */
  const recordLocalFailure = React.useCallback(
    (error: unknown, setLocal: (message: string) => void) => {
      const kind = boardFailureKind(error)
      if (boardFailureHidesContent(kind)) {
        recordRefusal(kind)
        return
      }
      setLocal(error instanceof Error ? error.message : String(error))
    },
    [recordRefusal]
  )

  const loadAudit = React.useCallback(
    async (cursor: number) => {
      const token = generation.current
      setAuditLoading(true)
      try {
        const page = await callInspect({
          run: runId,
          accessCursor: cursor,
          accessLimit: AUDIT_PAGE_LIMIT
        })
        if (generation.current !== token) {
          return
        }
        const next = page.accesses
        if (!next) {
          setAuditFailure(
            translate('components.runs.board.auditNotReported', 'this reply carried no audit page')
          )
          return
        }
        setAccesses((current) => (cursor === 0 ? next.accesses : [...current, ...next.accesses]))
        setAccessNext(next.nextCursor)
        setAccessHasMore(next.hasMore)
        setAuditFailure(null)
      } catch (error) {
        if (generation.current === token) {
          recordLocalFailure(error, setAuditFailure)
        }
      } finally {
        if (generation.current === token) {
          setAuditLoading(false)
        }
      }
    },
    [callInspect, recordLocalFailure, runId]
  )

  const loadFirstPage = React.useCallback(async () => {
    const token = (generation.current += 1)
    setLoading(true)
    // A refresh supersedes the pages still in flight: their `finally` is skipped by the token, so the
    // flags have to be cleared here or a "load more" button stays disabled forever.
    setLoadingMore(false)
    setAuditLoading(false)
    try {
      const page = await callInspect({ run: runId, limit: PAGE_LIMIT, ...filters })
      if (generation.current !== token) {
        return
      }
      setReply({
        counts: page.counts,
        posts: page.page.posts,
        nextSince: page.page.nextSince,
        hasMore: page.page.hasMore,
        observedAt: new Date().toISOString()
      })
      setFailure(null)
      // A reload re-reads the projection: a body fetched before it may no longer match, and the audit
      // rows belonged to the previous reply's counters — never present them as one snapshot.
      closePost()
      setAccesses([])
      setAccessNext(0)
      setAccessHasMore(false)
      setAuditFailure(null)
      if (auditOpenRef.current) {
        void loadAudit(0)
      }
    } catch (error) {
      if (generation.current !== token) {
        return
      }
      const kind = boardFailureKind(error)
      if (boardFailureHidesContent(kind)) {
        recordRefusal(kind)
        return
      }
      // A transport failure keeps the last reply: the panel shows it as stale instead of zeros.
      setFailure(kind)
    } finally {
      if (generation.current === token) {
        setLoading(false)
      }
    }
  }, [callInspect, closePost, filters, loadAudit, recordRefusal, runId])

  // Switching Run (or re-mounting for another host) is a new subject: drop everything that belonged
  // to the previous one, and let the generation token refuse its late reply.
  React.useEffect(() => {
    generation.current += 1
    setReply(null)
    setFailure(null)
    setAccesses([])
    setAccessNext(0)
    setAccessHasMore(false)
    setAuditLoading(false)
    setAuditOpen(false)
    closePost()
  }, [closePost, runId])

  React.useEffect(() => {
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

  const presentation = boardPresentation({
    loading,
    failure,
    hasReply: reply !== null,
    postCount: reply ? reply.counts.postCount : null
  })
  const showsContent = boardShowsContent(presentation)

  const observation: BoardObservation = {
    runId,
    presentation,
    postCount: showsContent && reply ? reply.counts.postCount : null,
    stale: presentation === 'stale',
    observedAt: showsContent && reply ? reply.observedAt : null,
    closedAt: showsContent && reply ? reply.counts.closedAt : null
  }
  const observationRef = React.useRef(observation)
  observationRef.current = observation
  const onObservationRef = React.useRef(onObservation)
  onObservationRef.current = onObservation

  React.useEffect(() => {
    onObservationRef.current?.(observationRef.current)
  }, [presentation, reply])

  const loadMore = React.useCallback(async () => {
    if (!reply) {
      return
    }
    const token = generation.current
    setLoadingMore(true)
    try {
      const page = await callInspect({
        run: runId,
        cursor: reply.nextSince,
        limit: PAGE_LIMIT,
        ...filters
      })
      if (generation.current !== token) {
        return
      }
      setReply((current) =>
        current
          ? {
              ...current,
              posts: [...current.posts, ...page.page.posts],
              nextSince: page.page.nextSince,
              hasMore: page.page.hasMore
            }
          : current
      )
      setFailure(null)
    } catch (error) {
      if (generation.current === token) {
        const kind = boardFailureKind(error)
        if (boardFailureHidesContent(kind)) {
          recordRefusal(kind)
        } else {
          setFailure(kind)
        }
      }
    } finally {
      if (generation.current === token) {
        setLoadingMore(false)
      }
    }
  }, [callInspect, filters, recordRefusal, reply, runId])

  const openPost = React.useCallback(
    async (postId: string) => {
      if (openPostRef.current === postId) {
        closePost()
        return
      }
      const token = generation.current
      openPostRef.current = postId
      setOpenPostId(postId)
      setDetail(null)
      setDetailFailure(null)
      try {
        const page = await callInspect({ run: runId, post: postId })
        if (generation.current !== token || openPostRef.current !== postId) {
          return
        }
        setDetail(page.post ?? null)
      } catch (error) {
        if (generation.current !== token || openPostRef.current !== postId) {
          return
        }
        // A refused body read hides the whole Board; only a transport failure stays local to it.
        recordLocalFailure(error, setDetailFailure)
      }
    },
    [callInspect, closePost, recordLocalFailure, runId]
  )

  return (
    <div
      className="space-y-3"
      data-run-board-panel={runId}
      data-run-board-state={presentation}
      data-run-board-stale={presentation === 'stale' ? '' : undefined}
    >
      <RunBoardSummary
        presentation={presentation}
        failure={failure}
        reply={reply}
        loading={loading}
      />

      <div className="flex flex-wrap items-center gap-2">
        <span
          className={`rounded-md border px-1.5 py-0.5 text-[11px] ${boardStatusChipClass(observation)}`}
          data-run-board-status=""
        >
          {boardStatusLabel(observation)}
        </span>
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
          disabled={loading}
          className="h-7 rounded-md border border-border/60 px-2 text-[12px] hover:bg-muted/40 disabled:opacity-50"
          onClick={() => void loadFirstPage()}
          data-run-board-reload=""
        >
          {translate('components.runs.board.reload', 'Reload')}
        </button>
        <button
          type="button"
          aria-expanded={auditOpen}
          disabled={!showsContent}
          className="h-7 rounded-md border border-border/60 px-2 text-[12px] hover:bg-muted/40 disabled:opacity-50"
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

      {showsContent && reply ? (
        <RunBoardPosts
          posts={reply.posts}
          postCount={reply.counts.postCount}
          filtersActive={filtersActive}
          stale={presentation === 'stale'}
          openPostId={openPostId}
          detail={detail}
          detailFailure={detailFailure}
          hasMore={reply.hasMore}
          loadingMore={loadingMore}
          onOpenPost={(postId) => void openPost(postId)}
          onLoadMore={() => void loadMore()}
        />
      ) : null}

      {auditOpen && showsContent ? (
        <RunBoardAudit
          rows={accesses}
          total={reply ? reply.counts.accessCount : null}
          hasMore={accessHasMore}
          loading={auditLoading}
          stale={presentation === 'stale'}
          failure={auditFailure}
          onLoadMore={() => void loadAudit(accessNext)}
          onReload={() => void loadAudit(0)}
        />
      ) : null}

      <p className="text-[11px] text-muted-foreground">
        {translate(
          'components.runs.board.readOnly',
          'This view is read-only: an observer open creates no Worker access row, and an access record shows response preparation, not delivery or understanding.'
        )}
      </p>
    </div>
  )
}
