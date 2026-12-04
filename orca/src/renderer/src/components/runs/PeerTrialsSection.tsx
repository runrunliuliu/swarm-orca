import React from 'react'
import type { PeerTrialStatusResult } from '../../../../shared/peer-trial'
import type { PeerTrialEntry } from '@/lib/peer-trial-entries'
import { PeerTrialPanel, type PeerTrialStopCall } from './PeerTrialPanel'
import { PeerOverviewPanel } from './PeerOverviewPanel'
import type { WorkerListCall } from './RunWorkersPanel'
import { translate } from '@/i18n/i18n'

/**
 * The Peer trial list and the selected trial's two panels.
 *
 * The list is a catalogue of host launch records merged with this device's receipts (see
 * `lib/peer-trial-entries`). It renders no trial state of its own: the header and Overview below it
 * show whatever `peerStatus` last projected, and a host-list failure is a named stale notice, not an
 * empty catalogue.
 */
export function PeerTrialsSection({
  entries,
  selectedLaunchId,
  onSelect,
  loading,
  error,
  nextCursor,
  onRefresh,
  onLoadMore,
  selectedEntry,
  status,
  failure,
  reload,
  callStop,
  callWorkerList,
  openTerminal
}: {
  entries: PeerTrialEntry[]
  selectedLaunchId: string | null
  onSelect: (launchId: string) => void
  loading: boolean
  error: string | null
  nextCursor: string | null
  onRefresh: () => void
  onLoadMore: () => void
  selectedEntry: PeerTrialEntry | null
  status: PeerTrialStatusResult | null
  failure: string | null
  reload: () => Promise<void>
  callStop: PeerTrialStopCall
  callWorkerList: WorkerListCall
  openTerminal: (handle: string) => void
}): React.JSX.Element {
  return (
    <section className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-[12px] font-semibold uppercase tracking-wide text-muted-foreground">
          {translate('components.runs.trials.title', 'Peer trials on this host')}
        </h2>
        <button
          type="button"
          disabled={loading}
          className="h-6 rounded-md border border-border/60 px-1.5 text-[11.5px] hover:bg-muted/40 disabled:opacity-50"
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
        <div className="flex flex-wrap gap-1">
          {entries.map((entry) => (
            <button
              key={entry.launchId}
              type="button"
              aria-pressed={entry.launchId === selectedLaunchId}
              data-peer-trial-source={entry.source}
              className={`h-7 rounded-md border px-2 text-[12px] ${
                entry.launchId === selectedLaunchId
                  ? 'border-primary/60 bg-primary/10 font-medium'
                  : 'border-border/60 hover:bg-muted/40'
              }`}
              onClick={() => onSelect(entry.launchId)}
            >
              {entry.trialId || entry.launchId}
            </button>
          ))}
          {nextCursor ? (
            <button
              type="button"
              disabled={loading}
              className="h-7 rounded-md border border-border/60 px-2 text-[12px] hover:bg-muted/40 disabled:opacity-50"
              onClick={onLoadMore}
              data-runs-trials-more=""
            >
              {translate('components.runs.trials.loadMore', 'Load more trials')}
            </button>
          ) : null}
        </div>
      )}
      {selectedEntry ? (
        <div className="space-y-2" key={selectedEntry.launchId}>
          <PeerTrialPanel
            receipt={selectedEntry}
            status={status}
            failure={failure}
            reload={reload}
            callStop={callStop}
          />
          <PeerOverviewPanel
            launchId={selectedEntry.launchId}
            overview={status?.overview ?? null}
            statusFailure={failure}
            callWorkerList={callWorkerList}
            openTerminal={openTerminal}
          />
        </div>
      ) : null}
    </section>
  )
}
