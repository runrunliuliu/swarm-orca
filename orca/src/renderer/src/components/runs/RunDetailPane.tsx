import React from 'react'
import type { RunCatalogueRow } from '@/lib/runs-wire-types'
import { RunBoardPanel, type BoardInspectCall, type BoardObservation } from './RunBoardPanel'
import { boardStatusChipClass, boardStatusLabel } from './board-status-label'
import { RunWorkersPanel, type WorkerListCall } from './RunWorkersPanel'
import { InfoHint } from './InfoHint'
import { translate } from '@/i18n/i18n'

/**
 * The selected Run in the detail pane (design §2 of `docs/design/runs-page-ui.md`).
 *
 * The heading states the objective, ID and creation time the catalogue carried. The Board is the
 * first tab because the page exists to make it observable; Workers stays an explicit second tab.
 *
 * Per-Run stop is not drawn: §4.3 teardown belongs to the Run's lifecycle owner, so this pane says
 * so and leaves the stop route where it belongs — the selected trial, not a Run control that would
 * have to impersonate an owner.
 */
export type RunDetailTab = 'board' | 'workers'

export function RunDetailPane({
  run,
  hostLabel,
  tab,
  onSelectTab,
  observation,
  callBoardInspect,
  callWorkerList,
  subscribeBoardRevision,
  onObservation,
  openTerminal
}: {
  run: RunCatalogueRow
  hostLabel: string
  tab: RunDetailTab
  onSelectTab: (tab: RunDetailTab) => void
  /** The Board observation of *this* Run, or `null` when it has not been observed. */
  observation: BoardObservation | null
  callBoardInspect: BoardInspectCall
  callWorkerList: WorkerListCall
  subscribeBoardRevision: (runId: string, listener: () => void) => () => void
  onObservation: (observation: BoardObservation) => void
  openTerminal: (handle: string) => void
}): React.JSX.Element {
  return (
    <div className="space-y-3" data-runs-detail={run.id}>
      <div className="rounded-md border border-border/60 bg-muted/20 px-3 py-2">
        <h2 className="text-[14px] font-semibold">{run.objective?.trim() || run.id}</h2>
        <p className="truncate font-mono text-[11px] text-muted-foreground">
          {run.id} ·{' '}
          {translate('components.runs.detail.created', 'created {{value0}}', {
            value0: run.created_at ?? '—'
          })}
        </p>
        <p className="mt-1 flex items-center gap-1 text-[11px] text-muted-foreground">
          <span data-run-stop-unavailable="">
            {translate('components.runs.detail.stopUnavailableShort', 'Per-Run stop is unavailable.')}
          </span>
          <InfoHint
            label={translate('components.runs.detail.stopAbout', 'About stopping a Run')}
            text={translate(
              'components.runs.detail.stopNote',
              'Per-Run stop is unavailable: a Run is stopped by its lifecycle owner. Trial controls remain in the trial view.'
            )}
          />
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <div
          role="tablist"
          aria-label={translate('components.runs.detail.tabs', 'Run detail')}
          className="flex gap-0.5 rounded-md border border-input bg-input/30 p-0.5"
        >
          {(['board', 'workers'] as const).map((value) => (
            <button
              key={value}
              id={`runs-tab-${value}`}
              type="button"
              role="tab"
              aria-selected={tab === value}
              aria-controls={`runs-panel-${value}`}
              className={`h-7 rounded-[5px] px-3 text-[12.5px] ${
                tab === value
                  ? 'bg-muted font-medium text-foreground'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
              onClick={() => onSelectTab(value)}
            >
              {value === 'workers'
                ? translate('components.runs.detail.workers', 'Workers')
                : translate('components.runs.detail.board', 'Board')}
            </button>
          ))}
        </div>
        {observation ? (
          <span
            className={`rounded-md border px-1.5 py-0.5 text-[11px] ${boardStatusChipClass(observation)}`}
            data-runs-run-board-state={observation.presentation}
          >
            {boardStatusLabel(observation)}
          </span>
        ) : null}
      </div>

      <div
        role="tabpanel"
        id={`runs-panel-${tab}`}
        aria-labelledby={`runs-tab-${tab}`}
        data-runs-tabpanel={tab}
      >
        {tab === 'board' ? (
          <RunBoardPanel
            key={`${hostLabel}:${run.id}:board`}
            runId={run.id}
            callInspect={callBoardInspect}
            subscribeToRevision={subscribeBoardRevision}
            onObservation={onObservation}
          />
        ) : (
          <RunWorkersPanel
            key={`${hostLabel}:${run.id}:workers`}
            runId={run.id}
            callList={callWorkerList}
            onOpenTerminal={openTerminal}
          />
        )}
      </div>
    </div>
  )
}
