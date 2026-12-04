import React from 'react'
import type { PeerTrialStatusResult } from '../../../../shared/peer-trial'
import type { PeerTrialEntry } from '@/lib/peer-trial-entries'
import { PeerTrialPanel, type PeerTrialStopCall } from './PeerTrialPanel'
import { PeerOverviewPanel } from './PeerOverviewPanel'
import type { WorkerListCall } from './RunWorkersPanel'
import { translate } from '@/i18n/i18n'

/**
 * The Peer trial list (rail) and the selected trial's own panels (detail pane).
 *
 * The list is a catalogue of host launch records merged with this device's receipts (see
 * `lib/peer-trial-entries`). It renders no trial state of its own: the header and Overview show
 * whatever `peerStatus` last projected, and a host-list failure is a named stale notice, not an
 * empty catalogue.
 *
 * The two lists in the rail are deliberately siblings: a trial reports counts, not the Run ids it
 * created, so the trial list is never used to filter or annotate the host catalogue (design §2).
 * `boardEnabled` is labelled as **recorded configuration** — it is not proof that inspection works
 * now, and it is not a substitute for the selected Run's `boardInspect`.
 */
export function PeerTrialsList({
  entries,
  selectedLaunchId,
  onSelect,
  loading,
  error,
  nextCursor,
  onRefresh,
  onLoadMore
}: {
  entries: PeerTrialEntry[]
  selectedLaunchId: string | null
  onSelect: (launchId: string) => void
  loading: boolean
  error: string | null
  nextCursor: string | null
  onRefresh: () => void
  onLoadMore: () => void
}): React.JSX.Element {
  return (
    <section className="space-y-2" aria-label={translate('components.runs.trials.title', 'Peer trials')}>
      <div className="flex flex-wrap items-baseline gap-2">
        <h2 className="text-[12px] font-semibold uppercase tracking-wide text-muted-foreground">
          {translate('components.runs.trials.title', 'Peer trials')}
        </h2>
        <span className="text-[11px] text-muted-foreground" data-runs-trials-count="">
          {translate('components.runs.trials.loaded', '{{value0}} loaded', {
            value0: String(entries.length)
          })}
        </span>
        <button
          type="button"
          disabled={loading}
          className="ml-auto h-6 rounded-md border border-border/60 px-1.5 text-[11.5px] hover:bg-muted/40 disabled:opacity-50"
          onClick={onRefresh}
          data-runs-trials-refresh=""
        >
          {translate('components.runs.trials.refresh', 'Refresh')}
        </button>
      </div>
      {error ? (
        <p
          className="rounded-md border border-destructive/40 bg-destructive/5 px-2 py-1.5 text-[12px] text-destructive"
          data-runs-trials-failed=""
        >
          {translate(
            'components.runs.trials.failed',
            'Could not read this host’s Peer trials: {{value0}}. What is shown below may be stale.',
            { value0: error }
          )}
        </p>
      ) : null}
      {entries.length === 0 ? (
        <p className="text-[12px] text-muted-foreground" data-runs-empty-trials="">
          {translate(
            'components.runs.trials.empty',
            'No Peer trial is recorded on this execution host or this device yet. Start one from the workspace composer, or with orchestration peer-launch; a trial is never derived from an existing Run.'
          )}
        </p>
      ) : (
        <ul className="space-y-1">
          {entries.map((entry) => {
            const selected = entry.launchId === selectedLaunchId
            return (
              <li key={entry.launchId}>
                <button
                  type="button"
                  aria-current={selected ? 'true' : undefined}
                  data-peer-trial-source={entry.source}
                  data-peer-trial-entry={entry.launchId}
                  className={`w-full rounded-md border px-2 py-1.5 text-left ${
                    selected
                      ? 'border-primary/60 bg-primary/10'
                      : 'border-border/60 hover:bg-muted/40'
                  }`}
                  onClick={() => onSelect(entry.launchId)}
                >
                  <span className="flex flex-wrap items-baseline gap-1.5">
                    <span className="min-w-0 flex-1 truncate font-mono text-[12px] font-medium">
                      {entry.trialId || entry.launchId}
                    </span>
                    <span
                      className={`shrink-0 rounded border border-border/60 px-1 text-[10.5px] ${
                        entry.boardEnabled
                          ? 'text-status-success'
                          : 'text-muted-foreground'
                      }`}
                      title={translate(
                        'components.runs.trials.configurationNote',
                        'Recorded trial configuration, not current Board access.'
                      )}
                    >
                      {entry.boardEnabled
                        ? translate(
                            'components.runs.trials.configuredOn',
                            'Board configured ON'
                          )
                        : translate(
                            'components.runs.trials.configuredOff',
                            'Board configured OFF'
                          )}
                    </span>
                  </span>
                  <span className="block truncate text-[11px] text-muted-foreground">
                    {translate('components.runs.trials.planned', '{{value0}} planned peers · configuration only', {
                      value0: String(entry.peers)
                    })}
                  </span>
                </button>
              </li>
            )
          })}
        </ul>
      )}
      {nextCursor ? (
        <button
          type="button"
          disabled={loading}
          className="h-7 w-full rounded-md border border-border/60 px-2 text-[12px] hover:bg-muted/40 disabled:opacity-50"
          onClick={onLoadMore}
          data-runs-trials-more=""
        >
          {translate('components.runs.trials.loadMore', 'Load more trials')}
        </button>
      ) : null}
      <p className="text-[11px] text-muted-foreground">
        {translate(
          'components.runs.trials.separateLists',
          'Trials and the host catalogue are separate lists. No trial → Run association is inferred here.'
        )}
      </p>
    </section>
  )
}

/** The selected trial's header and Overview. Trial authority stays trial-scoped (design §2). */
export function PeerTrialDetail({
  entry,
  status,
  failure,
  reload,
  callStop,
  callWorkerList,
  openTerminal
}: {
  entry: PeerTrialEntry
  status: PeerTrialStatusResult | null
  failure: string | null
  reload: () => Promise<void>
  callStop: PeerTrialStopCall
  callWorkerList: WorkerListCall
  openTerminal: (handle: string) => void
}): React.JSX.Element {
  return (
    <div className="space-y-2" key={entry.launchId}>
      <PeerTrialPanel
        receipt={entry}
        status={status}
        failure={failure}
        reload={reload}
        callStop={callStop}
      />
      <PeerOverviewPanel
        launchId={entry.launchId}
        overview={status?.overview ?? null}
        statusFailure={failure}
        callWorkerList={callWorkerList}
        openTerminal={openTerminal}
      />
    </div>
  )
}
