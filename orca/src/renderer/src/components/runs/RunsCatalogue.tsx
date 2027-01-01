import React from 'react'
import type { RunCatalogueRow } from '@/lib/runs-wire-types'
import { compactTraceId, formatShortStamp } from '@/lib/peer-runs-projection'
import { InfoHint } from './InfoHint'
import { translate } from '@/i18n/i18n'

/**
 * The host Run catalogue in the rail (design §2 of `docs/design/runs-page-ui.md`).
 *
 * `runList` carries no Board configuration, so a row that has never been inspected shows `—`, never
 * `0` and never OFF. Only the selected Run is inspected; this list never fans out one request per
 * row. The filter covers **loaded** rows and says so — it is not a host-wide search.
 *
 * Rows are two lines: the objective and its observation chip, then the Run id and a row-sized
 * timestamp. The `—` legend is a tooltip on the column header rather than a footer paragraph, so the
 * list itself carries only data.
 */
export function RunsCatalogue({
  runs,
  loadedCount,
  selectedRunId,
  selectedRunChip,
  mentoredRunIds,
  onSelect,
  loading,
  error,
  nextCursor,
  onRefresh,
  onLoadMore,
  filter,
  onFilterChange
}: {
  runs: RunCatalogueRow[]
  /** Rows read so far, before filtering, so the header states what the filter searched. */
  loadedCount: number
  selectedRunId: string | null
  /** Board state of the selected Run, or `null` while nothing has been observed. */
  selectedRunChip: string | null
  /** Exact Run ids with a durable mentored-pair record; absent until the pair list is `ok`. */
  mentoredRunIds?: ReadonlySet<string>
  onSelect: (runId: string) => void
  loading: boolean
  error: string | null
  nextCursor: string | null
  /** Re-read the catalogue from its own authority; independent of the trial list's refresh. */
  onRefresh: () => void
  onLoadMore: () => void
  filter: string
  onFilterChange: (value: string) => void
}): React.JSX.Element {
  return (
    <section
      className="space-y-2"
      aria-label={translate('components.runs.catalogue.title', 'Runs on this host')}
    >
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-[12px] font-semibold uppercase tracking-wide text-muted-foreground">
          {translate('components.runs.catalogue.title', 'Runs on this host')}
        </h2>
        <span className="text-[11px] text-muted-foreground">
          {translate('components.runs.catalogue.loaded', '{{value0}} loaded', {
            value0: String(loadedCount)
          })}
        </span>
        <span className="ml-auto flex items-center gap-1 text-[10.5px] uppercase tracking-wide text-muted-foreground">
          {translate('components.runs.catalogue.boardColumn', 'Board')}
          <InfoHint
            label={translate(
              'components.runs.catalogue.boardColumnAbout',
              'About the Board column'
            )}
            text={translate(
              'components.runs.catalogue.unobserved',
              '— = no Board observation for this selection. Other Runs are not queried in the background.'
            )}
          />
        </span>
        <button
          type="button"
          disabled={loading}
          className="h-6 rounded-md border border-border/60 px-1.5 text-[11.5px] hover:bg-muted/40 disabled:opacity-50"
          onClick={onRefresh}
          data-runs-catalogue-refresh=""
        >
          {translate('components.runs.catalogue.refresh', 'Refresh')}
        </button>
      </div>
      {error ? (
        <p
          className="rounded-md border border-destructive/40 bg-destructive/5 px-2 py-1.5 text-[12px] text-destructive"
          data-runs-catalogue-failed=""
        >
          {translate('components.runs.catalogue.failed', 'Could not read Runs: {{value0}}', {
            value0: error
          })}
        </p>
      ) : null}
      <label className="block text-[11px] text-muted-foreground">
        {translate('components.runs.catalogue.filter', 'Filter loaded Runs')}
        <input
          type="search"
          value={filter}
          onChange={(event) => onFilterChange(event.target.value)}
          placeholder={translate(
            'components.runs.catalogue.filterPlaceholder',
            'Objective or Run ID'
          )}
          className="mt-1 h-7 w-full rounded-md border border-input bg-input/30 px-2 text-[12px] text-foreground outline-none focus:border-ring focus:ring-[3px] focus:ring-ring/50"
          data-runs-catalogue-filter=""
        />
      </label>
      <ul className="space-y-1" data-runs-catalogue="">
        {runs.map((run) => {
          const selected = run.id === selectedRunId
          const chip = selected && selectedRunChip ? selectedRunChip : '—'
          return (
            <li key={run.id}>
              <button
                type="button"
                aria-current={selected ? 'true' : undefined}
                className={`w-full rounded-md border border-l-2 px-2 py-1.5 text-left ${
                  selected
                    ? 'border-primary/60 border-l-primary bg-primary/10'
                    : 'border-transparent border-l-transparent hover:bg-muted/40'
                }`}
                onClick={() => onSelect(run.id)}
                data-runs-run={run.id}
              >
                <span className="flex min-w-0 items-center gap-1.5">
                  <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium">
                    {run.objective?.trim() || run.id}
                  </span>
                  {mentoredRunIds?.has(run.id) ? (
                    <span
                      className="shrink-0 rounded border border-ai-action-accent/40 bg-ai-action-accent/10 px-1 text-[10px] font-medium text-ai-action-accent"
                      data-runs-run-pair="mentored"
                    >
                      {translate('components.runs.catalogue.mentored', 'Mentored')}
                    </span>
                  ) : null}
                  <span
                    className="shrink-0 rounded border border-border/60 px-1 text-[10.5px] text-muted-foreground"
                    data-runs-run-state={chip}
                    title={translate(
                      'components.runs.catalogue.boardColumnHint',
                      'Board observation of this Run. — means it has not been inspected.'
                    )}
                  >
                    {chip}
                  </span>
                </span>
                <span className="mt-0.5 flex min-w-0 flex-wrap items-baseline gap-x-1.5 gap-y-0.5 font-mono text-[10.5px] text-muted-foreground">
                  <span className="min-w-0 break-all" title={run.id}>
                    {compactTraceId(run.id, 10)}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span className="shrink-0 tabular-nums" title={run.created_at ?? undefined}>
                    {formatShortStamp(run.created_at)}
                  </span>
                </span>
              </button>
            </li>
          )
        })}
        {runs.length === 0 && !loading ? (
          <li className="text-[12px] text-muted-foreground" data-runs-catalogue-empty="">
            {loadedCount === 0
              ? translate('components.runs.catalogue.empty', 'This host has no Runs.')
              : translate(
                  'components.runs.catalogue.noMatch',
                  'No loaded Run matches this filter. Clear it to see the other {{value0}} loaded Runs.',
                  { value0: String(loadedCount) }
                )}
          </li>
        ) : null}
      </ul>
      {nextCursor ? (
        <button
          type="button"
          disabled={loading}
          className="h-7 w-full rounded-md border border-border/60 px-2 text-[12px] hover:bg-muted/40 disabled:opacity-50"
          onClick={onLoadMore}
        >
          {translate('components.runs.catalogue.loadMore', 'Load more Runs')}
        </button>
      ) : null}
    </section>
  )
}
