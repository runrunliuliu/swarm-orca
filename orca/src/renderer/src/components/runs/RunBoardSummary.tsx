import React from 'react'
import {
  boardFailureCopy,
  boardShowsContent,
  type BoardPanelFailure,
  type BoardPresentation
} from '@/lib/board-observation'
import { formatObservedAt, formatObservedAtClock } from '@/lib/peer-runs-projection'
import type { BoardInspectWire } from '@/lib/runs-wire-types'
import { translate } from '@/i18n/i18n'

/**
 * The selected Run's Board summary: the four counters, then the one notice that belongs to the
 * presentation case (design §3.1 of `docs/design/runs-page-ui.md`).
 *
 * The counters are `—` until a reply exists, and stay `—` when the case hides content, because a
 * refusal is not a zero. Closure gets its own line rather than replacing the counters: closed is
 * still readable, and it is neither OFF nor proof that every Worker exited.
 */
export function RunBoardSummary({
  presentation,
  failure,
  reply,
  loading
}: {
  presentation: BoardPresentation
  failure: BoardPanelFailure | null
  /** The retained reply, or `null` when this view holds none. */
  reply: { counts: BoardInspectWire['counts']; observedAt: string } | null
  loading: boolean
}): React.JSX.Element {
  const showsContent = boardShowsContent(presentation)
  const shown = showsContent && reply ? reply : null
  const closedAt = shown?.counts.closedAt ?? null
  const observedHint =
    presentation === 'stale'
      ? translate('components.runs.board.freshnessStale', 'Last successful reply · stale')
      : shown
        ? translate('components.runs.board.freshnessSuccess', 'Successful observer read')
        : loading
          ? translate('components.runs.board.freshnessPending', 'Reading…')
          : translate('components.runs.board.freshnessNone', 'No successful data reply')

  const cells = [
    {
      key: 'posts',
      label: translate('components.runs.board.posts', 'Posts'),
      value: shown ? String(shown.counts.postCount) : '—',
      hint: null,
      title: undefined
    },
    {
      key: 'accesses',
      label: translate('components.runs.board.workerAccesses', 'Worker accesses'),
      value: shown ? String(shown.counts.accessCount) : '—',
      hint: translate('components.runs.board.accessHint', 'list + read operations'),
      title: undefined
    },
    {
      key: 'revision',
      label: translate('components.runs.board.revision', 'Revision'),
      value: shown ? String(shown.counts.revision) : '—',
      hint: null,
      title: undefined
    },
    {
      key: 'observed',
      label: translate('components.runs.board.observedAt', 'Observed at'),
      value: shown ? formatObservedAtClock(shown.observedAt) : '—',
      hint: observedHint,
      title: shown ? formatObservedAt(shown.observedAt) : undefined
    }
  ]

  return (
    <>
      <dl className="grid grid-cols-2 gap-px overflow-hidden rounded-md border border-border/60 bg-border/60 md:grid-cols-4">
        {cells.map((cell) => (
          <div key={cell.key} className="min-w-0 bg-background px-2.5 py-2" data-run-board-cell={cell.key}>
            <dt className="text-[10.5px] uppercase tracking-wide text-muted-foreground">
              {cell.label}
            </dt>
            <dd className="text-[15px] font-semibold tabular-nums" title={cell.title}>
              {cell.value}
            </dd>
            {cell.hint ? <dd className="text-[10.5px] text-muted-foreground">{cell.hint}</dd> : null}
          </div>
        ))}
      </dl>

      {presentation === 'loading' ? (
        <p className="text-[12px] text-muted-foreground">
          {translate(
            'components.runs.board.loading',
            'Reading this Run’s Board… counters are unknown until the host answers.'
          )}
        </p>
      ) : null}

      {presentation === 'disabled' ? (
        <p className="rounded-md border border-border/60 bg-muted/30 px-2 py-1.5 text-[12px] text-muted-foreground">
          {translate('components.runs.board.disabledTitle', 'Shared Board is off')} ·{' '}
          {boardFailureCopy('board_disabled')}
        </p>
      ) : null}

      {presentation === 'denied' ? (
        <p
          className="rounded-md border border-destructive/40 bg-destructive/5 px-2 py-1.5 text-[12px] text-destructive"
          data-run-board-denied=""
        >
          {translate('components.runs.board.deniedTitle', 'Cannot inspect this Board')} ·{' '}
          {boardFailureCopy(failure ?? 'error')}
        </p>
      ) : null}

      {presentation === 'unsupported' ? (
        <p className="rounded-md border border-border/60 bg-muted/30 px-2 py-1.5 text-[12px] text-muted-foreground">
          {translate('components.runs.board.unsupportedTitle', 'Board capability unavailable')} ·{' '}
          {boardFailureCopy('unavailable')}
        </p>
      ) : null}

      {presentation === 'failed' ? (
        <p
          className="rounded-md border border-destructive/40 bg-destructive/5 px-2 py-1.5 text-[12px] text-destructive"
          data-run-board-failure={failure ?? undefined}
        >
          {boardFailureCopy(failure ?? 'error')}
        </p>
      ) : null}

      {presentation === 'stale' ? (
        <p
          className="rounded-md border border-status-warning-border bg-status-warning-background px-2 py-1.5 text-[12px] text-status-warning"
          data-run-board-stale-notice=""
          data-run-board-failure={failure ?? undefined}
        >
          {translate(
            'components.runs.board.stale',
            'Refresh failed. Showing this Run’s last successful reply from {{value0}}; it may be stale. A failed refresh is not an empty Board.',
            { value0: reply ? formatObservedAt(reply.observedAt) : 'not reported' }
          )}
        </p>
      ) : null}

      {closedAt ? (
        <p className="rounded-md border border-border/60 bg-muted/30 px-2 py-1.5 text-[12px] text-muted-foreground">
          {translate('components.runs.board.closed', 'Board closed at {{value0}}', {
            value0: formatObservedAt(closedAt)
          })}{' '}
          ·{' '}
          {translate(
            'components.runs.board.closedNote',
            'Observer inspection remains readable; closure is not OFF and does not prove every Worker exited.'
          )}
        </p>
      ) : null}
    </>
  )
}
