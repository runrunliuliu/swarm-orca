import React from 'react'
import { boardCoverage } from '@/lib/board-observation'
import { formatObservedAt } from '@/lib/peer-runs-projection'
import type { BoardAccessDescriptorWire } from '@/lib/runs-wire-types'
import { translate } from '@/i18n/i18n'

/**
 * The Worker access audit, rendered from `accesses.accesses` only (§3.2 of the Runs page design).
 *
 * Two operations share this ledger, so both are labelled with what they actually did: `list` is
 * metadata browsing, `read` is a body read. `counts.accessCount` counts both — it is not a
 * readership number, not a unique-reader count and not proof that a message was understood or
 * adopted. Coverage is stated because one page is not a complete history.
 *
 * The list is presentational: the panel owns fetching, cursors and the retained rows, so a failed
 * page here can never be mistaken for "no accesses".
 */
export function RunBoardAudit({
  rows,
  total,
  hasMore,
  loading,
  stale,
  failure,
  onLoadMore,
  onReload
}: {
  rows: BoardAccessDescriptorWire[]
  total: number | null
  hasMore: boolean
  loading: boolean
  /** The reply these rows belong to is retained after a failed refresh. */
  stale: boolean
  failure: string | null
  onLoadMore: () => void
  onReload: () => void
}): React.JSX.Element {
  const coverage = boardCoverage(rows.length, total, hasMore)
  return (
    <section className="space-y-1.5 rounded-md border border-border/60 px-2 py-2" data-run-board-audit="">
      <div className="flex flex-wrap items-baseline gap-2">
        <h3 className="text-[11.5px] font-semibold">
          {translate(
            'components.runs.board.auditCoverageTitle',
            'Worker access audit · {{value0}} of {{value1}}',
            {
              value0: String(coverage.loaded),
              value1: coverage.total === null ? '?' : String(coverage.total)
            }
          )}
        </h3>
        <button
          type="button"
          disabled={loading}
          className="ml-auto h-6 rounded-md border border-border/60 px-1.5 text-[11.5px] hover:bg-muted/40 disabled:opacity-50"
          onClick={onReload}
        >
          {translate('components.runs.board.auditReload', 'Reload audit')}
        </button>
      </div>
      <p className="text-[11px] text-muted-foreground">
        {translate(
          'components.runs.board.auditHint',
          'Worker list and read operations only. Opening the Board here never creates one of these rows.'
        )}
      </p>
      <p className="text-[11px] text-muted-foreground" data-run-board-audit-coverage="">
        {coverage.total === null
          ? translate(
              'components.runs.board.auditCoverageUnknown',
              '{{value0}} loaded operations · the reply reported no total',
              { value0: String(coverage.loaded) }
            )
          : coverage.complete
            ? translate(
                'components.runs.board.auditCoverageComplete',
                'All {{value0}} recorded operations.',
                { value0: String(coverage.total) }
              )
            : translate(
                'components.runs.board.auditCoveragePartial',
                '{{value0}} of {{value1}} recorded operations loaded; that page is not a complete history.',
                { value0: String(coverage.loaded), value1: String(coverage.total) }
              )}
        {' '}
        {translate(
          'components.runs.board.auditNotUnique',
          'Not a unique-reader count, and a record proves response preparation, not understanding or adoption.'
        )}
      </p>
      {stale ? (
        <p className="text-[11px] text-status-warning" data-run-board-audit-stale="">
          {translate(
            'components.runs.board.auditStale',
            'These rows were read before the failed refresh; they may not match the retained reply. Reload the audit to re-read them.'
          )}
        </p>
      ) : null}
      {failure ? (
        <p className="rounded-md border border-destructive/40 bg-destructive/5 px-2 py-1.5 text-[12px] text-destructive">
          {translate(
            'components.runs.board.auditFailed',
            'Could not read the audit ({{value0}}). The rows below are the last page that loaded.',
            { value0: failure }
          )}
        </p>
      ) : null}
      {rows.length === 0 ? (
        <p className="text-[12px] text-muted-foreground">
          {loading
            ? translate('components.runs.board.auditLoading', 'Reading the audit…')
            : translate(
                'components.runs.board.auditEmpty',
                'No logged Worker access yet. That is not the same as no posts.'
              )}
        </p>
      ) : (
        <ul className="space-y-0.5">
          {rows.map((access) => (
            <li
              key={access.accessId}
              className="space-y-0.5 border-t border-border/40 pt-1 text-[11.5px] text-muted-foreground"
              data-board-access-operation={access.operation}
            >
              <div className="flex flex-wrap items-baseline gap-x-2">
                <span className="w-8 shrink-0 text-right tabular-nums">#{access.seq}</span>
                <span className="shrink-0 text-foreground/80">
                  {access.operation === 'read'
                    ? translate('components.runs.board.auditOperationRead', 'read · body')
                    : translate('components.runs.board.auditOperationList', 'list · metadata')}
                </span>
                <span className="min-w-0 break-all">{access.readerDispatchId}</span>
                <span className="ml-auto shrink-0">{formatObservedAt(access.createdAt)}</span>
              </div>
              <div className="break-all pl-10">
                {access.returnedIds.length === 0
                  ? translate('components.runs.board.auditNoIds', '→ no ids returned')
                  : translate('components.runs.board.auditReturned', '→ {{value0}}', {
                      value0: access.returnedIds.join(', ')
                    })}
                {' · '}
                {access.responseBytes} B
              </div>
            </li>
          ))}
        </ul>
      )}
      {hasMore ? (
        <button
          type="button"
          disabled={loading}
          className="h-7 rounded-md border border-border/60 px-2 text-[12px] hover:bg-muted/40 disabled:opacity-50"
          onClick={onLoadMore}
        >
          {translate('components.runs.board.loadMoreAudit', 'Load more audit rows')}
        </button>
      ) : null}
    </section>
  )
}
