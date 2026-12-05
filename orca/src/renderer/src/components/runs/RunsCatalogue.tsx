import React from 'react'
import type { RunCatalogueRow } from '@/lib/runs-wire-types'
import { translate } from '@/i18n/i18n'

/**
 * The host Run catalogue in the rail (design §2 of `docs/design/runs-page-ui.md`).
 *
 * `runList` carries no Board configuration, so a row that has never been inspected shows `—`, never
 * `0` and never OFF. Only the selected Run is inspected; this list never fans out one request per
 * row. The filter covers **loaded** rows and says so — it is not a host-wide search.
 */
export function RunsCatalogue({
  runs,
  loadedCount,
  selectedRunId,
  selectedRunChip,
  onSelect,
  loading,
  error,
  nextCursor,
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
  onSelect: (runId: string) => void
  loading: boolean
  error: string | null
  nextCursor: string | null
  onLoadMore: () => void
  filter: string
  onFilterChange: (value: string) => void
}): React.JSX.Element {
  return (
    <section className="space-y-2" aria-label={translate('components.runs.catalogue.title', 'Runs on this host')}>
      <div className="flex flex-wrap items-baseline gap-2">
        <h2 className="text-[12px] font-semibold uppercase tracking-wide text-muted-foreground">
          {translate('components.runs.catalogue.title', 'Runs on this host')}
        </h2>
        <span className="text-[11px] text-muted-foreground">
          {translate('components.runs.catalogue.loaded', '{{value0}} loaded', {
            value0: String(loadedCount)
          })}
        </span>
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
          return (
            <li key={run.id}>
              <button
                type="button"
                aria-current={selected ? 'true' : undefined}
                className={`grid w-full grid-cols-[minmax(0,1fr)_auto] gap-x-1.5 rounded-md border border-l-2 px-2 py-1.5 text-left ${
                  selected
                    ? 'border-primary/60 border-l-primary bg-primary/10'
                    : 'border-transparent border-l-transparent hover:bg-muted/40'
                }`}
                onClick={() => onSelect(run.id)}
                data-runs-run={run.id}
              >
                <span className="min-w-0 truncate text-[12.5px] font-medium">
                  {run.objective?.trim() || run.id}
                </span>
                <span
                  className="shrink-0 rounded border border-border/60 px-1 text-[10.5px] text-muted-foreground"
                  data-runs-run-state={selected && selectedRunChip ? selectedRunChip : '—'}
                >
                  {selected && selectedRunChip ? selectedRunChip : '—'}
                </span>
                <span className="col-span-2 truncate font-mono text-[10.5px] text-muted-foreground">
                  {run.id} · {run.created_at ?? '—'}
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
      <p className="text-[11px] text-muted-foreground">
        {translate(
          'components.runs.catalogue.unobserved',
          '— = no Board observation for this selection. Other Runs are not queried in the background.'
        )}
      </p>
    </section>
  )
}
