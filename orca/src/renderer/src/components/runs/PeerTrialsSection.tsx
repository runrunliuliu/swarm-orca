import React from 'react'
import type { PeerTrialStatusResult } from '../../../../shared/peer-trial'
import type { PeerTrialEntry } from '@/lib/peer-trial-entries'
import {
  compactTraceId,
  formatShortStamp
} from '@/lib/peer-runs-projection'
import { PeerTrialPanel, type PeerTrialStopCall } from './PeerTrialPanel'
import { PeerOverviewPanel } from './PeerOverviewPanel'
import { RunBoardPanel, type BoardInspectCall, type BoardObservation } from './RunBoardPanel'
import { InfoHint } from './InfoHint'
import type { WorkerListCall } from './RunWorkersPanel'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { translate } from '@/i18n/i18n'

/**
 * The Peer trial list (rail) and the selected trial's own panels (detail pane).
 *
 * The list is a catalogue of host launch records merged with this device's receipts (see
 * `lib/peer-trial-entries`). It renders no live trial state of its own: a row carries the recorded
 * timestamp, launch id and planned peer count so repeated runs of the same `trialId` are
 * distinguishable, and the detail header/Overview show whatever `peerStatus` last projected. A
 * host-list failure is a named stale notice, not an empty catalogue.
 *
 * `boardEnabled` is labelled as **recorded configuration** — it is not proof that inspection works
 * now, and it is not a substitute for the selected Run's `boardInspect`. The note explaining that is
 * a tooltip on the row badge and in the section header, not repeated on every row.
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
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-[12px] font-semibold uppercase tracking-wide text-muted-foreground">
          {translate('components.runs.trials.title', 'Peer trials')}
        </h2>
        <span className="text-[11px] text-muted-foreground" data-runs-trials-count="">
          {translate('components.runs.trials.loaded', '{{value0}} loaded', {
            value0: String(entries.length)
          })}
        </span>
        <InfoHint
          className="ml-0.5"
          label={translate('components.runs.trials.about', 'About this list')}
          text={translate(
            'components.runs.trials.separateLists',
            'Trials and the host catalogue are separate lists. No trial → Run association is inferred here.'
          )}
        />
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
                  <span className="flex min-w-0 items-center gap-1.5">
                    <span className="min-w-0 flex-1 truncate font-mono text-[12px] font-medium">
                      {entry.trialId || entry.launchId}
                    </span>
                    <span
                      className={`shrink-0 rounded border border-border/60 px-1 text-[10.5px] ${
                        entry.boardEnabled ? 'text-status-success' : 'text-muted-foreground'
                      }`}
                      title={translate(
                        'components.runs.trials.configurationNote',
                        'Recorded trial configuration, not current Board access.'
                      )}
                    >
                      {entry.boardEnabled
                        ? translate('components.runs.trials.configuredOn', 'Board ON')
                        : translate('components.runs.trials.configuredOff', 'Board OFF')}
                    </span>
                    {entry.recordedState ? (
                      <span
                        className="shrink-0 rounded border border-border/60 px-1 text-[10px] text-muted-foreground"
                        title={translate(
                          'components.runs.trials.recordedStateNote',
                          'Recorded launch state from the host listing, not live trial state.'
                        )}
                        data-peer-trial-recorded-state={entry.recordedState}
                      >
                        {entry.recordedState}
                      </span>
                    ) : null}
                  </span>
                  {/* Wraps instead of widening the rail: a long id, the stamp and the peer count
                      stay readable in a 260 px column. The id is short here; its full value is in
                      `title` and in the detail's Details disclosure. */}
                  <span className="mt-0.5 flex min-w-0 flex-wrap items-baseline gap-x-1.5 gap-y-0.5 text-[11px] text-muted-foreground">
                    <span className="shrink-0 tabular-nums" title={entry.recordedAt || undefined}>
                      {formatShortStamp(entry.recordedAt)}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span className="min-w-0 break-all font-mono" title={entry.launchId}>
                      {compactTraceId(entry.launchId, 10)}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span className="shrink-0">
                      {translate('components.runs.trials.peerCount', '{{value0}} peers', {
                        value0: String(entry.peers)
                      })}
                    </span>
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
    </section>
  )
}

/**
 * The selected trial's header and its `Overview` | `Board` body (design §2.2, #204).
 *
 * The Board tab reads only the Run ids the projection's `members[].runId` explicitly reported. It
 * never derives a trial → Run association from timestamps, objectives or counts, and it inspects
 * exactly one of those Runs at a time: the selector picks which one, and no other Run is queried in
 * the background. With no reported `runId` the tab shows a neutral "no Run yet" note instead of a
 * Board that would have to guess a subject.
 */
export function PeerTrialDetail({
  entry,
  status,
  failure,
  reload,
  callStop,
  callWorkerList,
  callBoardInspect,
  subscribeBoardRevision,
  hostLabel,
  onObservation,
  openTerminal
}: {
  entry: PeerTrialEntry
  status: PeerTrialStatusResult | null
  failure: string | null
  reload: () => Promise<void>
  callStop: PeerTrialStopCall
  callWorkerList: WorkerListCall
  callBoardInspect: BoardInspectCall
  subscribeBoardRevision: (runId: string, listener: () => void) => () => void
  hostLabel: string
  onObservation: (observation: BoardObservation) => void
  openTerminal: (handle: string) => void
}): React.JSX.Element {
  const [tab, setTab] = React.useState<'overview' | 'board'>('overview')
  const [pickedRunId, setPickedRunId] = React.useState<string | null>(null)
  const memberRows = status?.overview?.members
  // The only trial → Run binding the UI is allowed to read: what the Runner's member projection
  // reported. Deduplicated in projection order so the selector does not reshuffle every poll.
  const runIds = React.useMemo(() => {
    const seen: string[] = []
    for (const member of memberRows ?? []) {
      if (member.runId && !seen.includes(member.runId)) {
        seen.push(member.runId)
      }
    }
    return seen
  }, [memberRows])
  const boardRunId =
    pickedRunId && runIds.includes(pickedRunId) ? pickedRunId : runIds[0] ?? null

  return (
    // The hook is its own name: `data-peer-trial-detail` already marks the panel's status paragraph,
    // and a selector for it must keep matching that text rather than the whole pane.
    <div className="space-y-2" key={entry.launchId} data-peer-trial-selected={entry.launchId}>
      <PeerTrialPanel
        receipt={entry}
        status={status}
        failure={failure}
        reload={reload}
        callStop={callStop}
      />

      {/* Radix Tabs gives the two subtabs roving focus and arrow-key activation; the selected body
          is the only one mounted, so no hidden second Board keeps polling. */}
      <Tabs
        value={tab}
        onValueChange={(value) => setTab(value as 'overview' | 'board')}
        className="gap-2"
      >
        <div className="flex flex-wrap items-center gap-2">
          <TabsList
            aria-label={translate('components.runs.trial.tabs', 'Trial detail')}
            className="h-auto gap-0.5 rounded-md border border-input bg-input/30 p-0.5"
          >
            <TabsTrigger
              value="overview"
              className="h-7 flex-none rounded-[5px] px-3 text-[12.5px]"
              data-peer-trial-tab="overview"
            >
              {translate('components.runs.trial.tabOverview', 'Overview')}
            </TabsTrigger>
            <TabsTrigger
              value="board"
              className="h-7 flex-none rounded-[5px] px-3 text-[12.5px]"
              data-peer-trial-tab="board"
            >
              {translate('components.runs.trial.tabBoard', 'Board')}
            </TabsTrigger>
          </TabsList>
          {tab === 'board' ? (
            <InfoHint
              label={translate('components.runs.trial.boardTabAbout', 'About this Board tab')}
              text={translate(
                'components.runs.trial.boardTabHint',
                'Inspects only the Run ids this trial reported in overview.members[].runId. Nothing is inferred from time, objective or counts, and other Runs are not queried.'
              )}
            />
          ) : null}
        </div>

        <TabsContent value="overview" data-peer-trial-tabpanel="overview">
          <PeerOverviewPanel
            launchId={entry.launchId}
            overview={status?.overview ?? null}
            statusFailure={failure}
            callWorkerList={callWorkerList}
            openTerminal={openTerminal}
          />
        </TabsContent>

        <TabsContent value="board" data-peer-trial-tabpanel="board">
          {status === null ? (
            <p className="text-[12px] text-muted-foreground">
              {translate('components.runs.trial.boardReading', 'Reading the trial projection…')}
            </p>
          ) : boardRunId ? (
            <div className="space-y-2">
              <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                <span className="uppercase tracking-wide">
                  {translate('components.runs.trial.boardRunLabel', 'Run')}
                </span>
                {runIds.length > 1 ? (
                  <Select value={boardRunId} onValueChange={setPickedRunId}>
                    <SelectTrigger
                      className="h-7 w-full max-w-96 text-[11.5px]"
                      aria-label={translate('components.runs.trial.boardRuns', 'Runs of this trial')}
                      title={boardRunId}
                      data-peer-trial-board-runs=""
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {runIds.map((runId) => {
                        const group = memberRows?.find((member) => member.runId === runId)?.group
                        return (
                          <SelectItem
                            key={runId}
                            value={runId}
                            title={runId}
                            data-peer-trial-board-run={runId}
                          >
                            <span className="font-mono">{runId}</span>
                            {group ? (
                              <span className="ml-2 text-muted-foreground">· {group}</span>
                            ) : null}
                          </SelectItem>
                        )
                      })}
                    </SelectContent>
                  </Select>
                ) : (
                  <span className="min-w-0 break-all font-mono" title={boardRunId}>
                    {boardRunId}
                  </span>
                )}
                {memberRows?.find((member) => member.runId === boardRunId)?.group ? (
                  <span className="shrink-0">
                    · {memberRows.find((member) => member.runId === boardRunId)?.group}
                  </span>
                ) : null}
              </div>
              {/* Keyed by host + Run so a different subject never inherits this one's reply, and a
                  host switch drops the old observation instead of presenting it for the new host. */}
              <RunBoardPanel
                key={`${hostLabel}:${boardRunId}:trial-board`}
                runId={boardRunId}
                callInspect={callBoardInspect}
                subscribeToRevision={subscribeBoardRevision}
                onObservation={onObservation}
              />
            </div>
          ) : (
            <p className="text-[12px] text-muted-foreground" data-peer-trial-board-empty="">
              {translate(
                'components.runs.trial.boardNoRun',
                'No Run is reported for this trial yet, so there is no Board to observe. A Run is never inferred here.'
              )}
            </p>
          )}
        </TabsContent>
      </Tabs>
    </div>
  )
}
