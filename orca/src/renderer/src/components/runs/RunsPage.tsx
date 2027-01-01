import React from 'react'
import {
  PEER_TRIAL_LIST_DEFAULT_LIMIT,
  type PeerTrialListResult,
  type PeerTrialSummary
} from '../../../../shared/peer-trial'
import { ORCHESTRATION_RUN_PAGE_LIMIT } from '../../../../shared/orchestration-run-pagination'
import type { RunListWire } from '@/lib/runs-wire-types'
import type { RuntimeMentoredPairList } from '@/lib/mentor-pair-persistence'
import type { PeerLaunchReceiptRecord } from '../../../../shared/peer-launch-receipts'
import { mergePeerTrialEntries } from '@/lib/peer-trial-entries'
import type { BoardInspectCall, BoardObservation } from './RunBoardPanel'
import { boardStatusLabel } from './board-status-label'
import { RunDetailPane, type RunDetailTab } from './RunDetailPane'
import type { WorkerListCall } from './RunWorkersPanel'
import { useRunMailbox, type RunInboxCall } from './use-run-mailbox'
import { useMentoredPairDirectory } from './use-mentored-pair-directory'
import type { PeerTrialStopCall } from './PeerTrialPanel'
import { PeerTrialDetail, PeerTrialsList } from './PeerTrialsSection'
import { RunsCatalogue } from './RunsCatalogue'
import { InfoHint } from './InfoHint'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { usePeerTrialStatus, type PeerTrialStatusCall } from '@/hooks/use-peer-trial-status'
import { translate } from '@/i18n/i18n'

/**
 * The Runs view: a Board-first observation surface (§2–§3 of `docs/design/runs-page-ui.md`, #192,
 * refined by #204).
 *
 * Two separate authorities are shown, deliberately not fused:
 *
 * - the **trials this host recorded**, read from `orchestration.peerList` and merged with this
 *   device's own receipts, each row's projection read from `peerStatus`;
 * - a **Run catalogue** read from `runList`, with the selected Run's Board and Workers.
 *
 * The bridge projects trial counts, not the Run ids a trial created, and `runList` carries no trial
 * attribution or Board configuration. So the catalogue is the host's Runs, not a per-trial filter,
 * and a row that was never inspected shows `—` rather than OFF or zero — inventing the mapping from
 * timestamps or objectives would be exactly the renderer-side inference §3.5B forbids.
 *
 * **Rail (#204):** the left column is a segmented `Peer Trials (N)` | `Runs (N)` switch. Each tab
 * keeps its own selection, refresh, filter and pagination; switching tabs never translates one
 * authority's selection into the other. Below `46rem` the pane becomes master-detail: selecting a
 * row shows its detail with a `← Back` bar, and the list stays mounted (hidden) so returning keeps
 * its filter and scroll position.
 *
 * Selection is exclusive: the detail pane shows the selected trial's trial-scoped panels (the stop
 * route stays a trial route) or the selected Run's Board/Workers, never a mixed heading. Only the
 * selected Run is inspected; there is no all-Run fan-out and no renderer-owned catalogue cache. The
 * retained `BoardObservation` is component state for the rail's `—`/summary distinction, not a
 * second source of truth.
 *
 * The launch's projection is polled **once** by this page and handed to the trial header and the
 * Overview, so the two panels cannot disagree about the same trial.
 */

export type RunsPageDeps = {
  /** The execution host being observed; a launch record belongs to exactly one of them. */
  hostLabel: string
  receipts: PeerLaunchReceiptRecord[]
  callRunList: (args: { limit: number; cursor?: string }) => Promise<RunListWire>
  callWorkerList: WorkerListCall
  callBoardInspect: BoardInspectCall
  callInbox?: RunInboxCall
  callMentoredPairList?: () => Promise<RuntimeMentoredPairList>
  callPeerStatus: PeerTrialStatusCall
  callPeerList: (args: { limit: number; cursor?: string }) => Promise<PeerTrialListResult>
  callPeerStop: PeerTrialStopCall
  subscribeBoardRevision: (runId: string, listener: () => void) => () => void
  openTerminal: (handle: string) => void
  closePage: () => void
}

/** Which authority the rail is showing. The two are never combined into one list. */
type RailTab = 'trials' | 'runs'

/** The catalogue is a convenience list, not the trial's authority: 15 s is a hint to re-read. */
const TRIAL_LIST_REFRESH_MS = 15_000
const EMPTY_INBOX: RunInboxCall = async () => ({ messages: [] })
const UNSUPPORTED_PAIRS = async (): Promise<RuntimeMentoredPairList> => ({ kind: 'unsupported' })

export function RunsPageView(deps: RunsPageDeps): React.JSX.Element {
  // A different execution host is a different component instance: every list, selection, saved
  // scroll position and Board observation is discarded with it. Keying by host is what makes the
  // first render after a host switch already host-correct — an effect would run too late, leaving
  // one frame where the old selection could be paired with the new host's RPC calls.
  return <RunsPageForHost key={deps.hostLabel} deps={deps} />
}

function RunsPageForHost({ deps }: { deps: RunsPageDeps }): React.JSX.Element {
  const [runs, setRuns] = React.useState<RunListWire['runs']>([])
  const [nextCursor, setNextCursor] = React.useState<string | null>(null)
  const [loadingRuns, setLoadingRuns] = React.useState(false)
  const [runsError, setRunsError] = React.useState<string | null>(null)
  const [hostTrials, setHostTrials] = React.useState<PeerTrialSummary[]>([])
  const [nextTrialCursor, setNextTrialCursor] = React.useState<string | null>(null)
  const [loadingTrials, setLoadingTrials] = React.useState(false)
  const [trialsError, setTrialsError] = React.useState<string | null>(null)
  const [railTab, setRailTab] = React.useState<RailTab>('trials')
  /** Each tab remembers its own subject; one tab's selection is never mapped onto the other. */
  const [trialSelection, setTrialSelection] = React.useState<string | null>(null)
  const [runSelection, setRunSelection] = React.useState<string | null>(null)
  /** Narrow panes are master-detail: false = list, true = selected detail above the fold. */
  const [narrowDetail, setNarrowDetail] = React.useState(false)
  const [manualTabs, setManualTabs] = React.useState<Partial<Record<string, RunDetailTab>>>({})
  const [runFilter, setRunFilter] = React.useState('')
  const [observation, setObservation] = React.useState<BoardObservation | null>(null)

  // Below `46rem` the list and the detail are two bounded panes, each scrolling itself: hiding one
  // cannot clamp the other's `scrollTop` or leave the detail at the list's old offset. Positions are
  // restored explicitly — per rail tab for the list, top-of-pane for a newly opened subject.
  const listRef = React.useRef<HTMLElement | null>(null)
  const detailRef = React.useRef<HTMLElement | null>(null)
  const listScroll = React.useRef<Record<RailTab, number>>({ trials: 0, runs: 0 })
  const detailScroll = React.useRef(0)

  const saveListScroll = (): void => {
    // Only while the list is the visible pane: a hidden pane reports `scrollTop === 0`, and saving
    // that would erase the position the operator is about to return to.
    if (!narrowDetail && listRef.current) {
      listScroll.current[railTab] = listRef.current.scrollTop
    }
  }

  React.useLayoutEffect(() => {
    const scroller = narrowDetail ? detailRef.current : listRef.current
    if (scroller) {
      scroller.scrollTop = narrowDetail ? detailScroll.current : listScroll.current[railTab]
    }
  }, [narrowDetail, railTab])

  const loadRuns = React.useCallback(
    async (cursor?: string) => {
      setLoadingRuns(true)
      try {
        const page = await deps.callRunList({
          limit: ORCHESTRATION_RUN_PAGE_LIMIT,
          ...(cursor ? { cursor } : {})
        })
        setRuns((current) => (cursor ? [...current, ...page.runs] : page.runs))
        setNextCursor(page.nextCursor ?? null)
        setRunsError(null)
      } catch (error) {
        setRunsError(error instanceof Error ? error.message : String(error))
      } finally {
        setLoadingRuns(false)
      }
    },
    [deps]
  )

  const loadTrials = React.useCallback(
    async (cursor?: string) => {
      setLoadingTrials(true)
      try {
        const page = await deps.callPeerList({
          limit: PEER_TRIAL_LIST_DEFAULT_LIMIT,
          ...(cursor ? { cursor } : {})
        })
        setHostTrials((current) => (cursor ? [...current, ...page.launches] : page.launches))
        setNextTrialCursor(page.nextCursor ?? null)
        setTrialsError(null)
      } catch (error) {
        // Keep the local receipts and the last host page: a lost read is not an empty catalogue.
        setTrialsError(error instanceof Error ? error.message : String(error))
      } finally {
        setLoadingTrials(false)
      }
    },
    [deps]
  )

  React.useEffect(() => {
    void loadRuns()
  }, [loadRuns])

  React.useEffect(() => {
    void loadTrials()
    const timer = window.setInterval(() => void loadTrials(), TRIAL_LIST_REFRESH_MS)
    return () => window.clearInterval(timer)
  }, [loadTrials])

  const callInbox = deps.callInbox ?? EMPTY_INBOX
  const callMentoredPairList = deps.callMentoredPairList ?? UNSUPPORTED_PAIRS
  const pairDirectory = useMentoredPairDirectory(callMentoredPairList)

  const entries = React.useMemo(
    () => mergePeerTrialEntries(deps.receipts, hostTrials),
    [deps.receipts, hostTrials]
  )

  // The fallback is *committed* once, not re-derived on every refresh: a derived `entries[0]` would
  // move the open detail to whatever sorts first the moment a newer launch is recorded, taking the
  // operator's Overview (or a pending Stop form) with it — the newest-first order is the list's, not
  // a statement that the subject changed. A pinned subject is replaced only when the list no longer
  // reports it, which is the same rule the single-selection model used.
  React.useEffect(() => {
    if (railTab !== 'trials') {
      return
    }
    setTrialSelection((current) =>
      current !== null && entries.some((entry) => entry.launchId === current)
        ? current
        : (entries[0]?.launchId ?? null)
    )
  }, [entries, railTab])

  // Same rule for the catalogue, whose authority is separate: a trial refresh never touches this.
  React.useEffect(() => {
    if (railTab !== 'runs') {
      return
    }
    setRunSelection((current) =>
      current !== null && runs.some((run) => run.id === current) ? current : (runs[0]?.id ?? null)
    )
  }, [railTab, runs])

  const selectedEntry =
    railTab === 'trials'
      ? (entries.find((entry) => entry.launchId === trialSelection) ?? entries[0] ?? null)
      : null
  const selectedRun =
    railTab === 'runs' ? (runs.find((run) => run.id === runSelection) ?? runs[0] ?? null) : null
  const trial = usePeerTrialStatus(selectedEntry?.launchId ?? '', deps.callPeerStatus)
  const { mailbox, refresh: refreshMailbox } = useRunMailbox(callInbox, selectedRun?.id ?? null)

  const mentoredRunIds = pairDirectory.mentoredRunIds
  const selectedPair = selectedRun ? (pairDirectory.pairByRunId.get(selectedRun.id) ?? null) : null

  const visibleRuns = React.useMemo(() => {
    const query = runFilter.trim().toLowerCase()
    if (!query) {
      return runs
    }
    return runs.filter((run) =>
      `${run.objective ?? ''} ${run.id} ${run.created_at ?? ''}`.toLowerCase().includes(query)
    )
  }, [runFilter, runs])

  const recordObservation = React.useCallback((next: BoardObservation) => {
    setObservation(next)
  }, [])

  const selectedRunObservation =
    observation && selectedRun !== null && observation.runId === selectedRun.id ? observation : null

  const boardDisabled = selectedRunObservation?.presentation === 'disabled'
  const autoTab: RunDetailTab =
    boardDisabled && (selectedPair !== null || mailbox.messages.length > 0) ? 'messages' : 'board'
  const activeTab = selectedRun ? (manualTabs[selectedRun.id] ?? autoTab) : 'board'
  const selectDetailTab = (next: RunDetailTab): void => {
    if (selectedRun) {
      setManualTabs((current) => ({ ...current, [selectedRun.id]: next }))
    }
  }

  const selectRailTab = (next: RailTab): void => {
    saveListScroll()
    setRailTab(next)
    setNarrowDetail(false)
  }

  /** Open the selected subject above the fold on a narrow pane; a new subject starts at its top. */
  const openDetail = (): void => {
    saveListScroll()
    detailScroll.current = 0
    setNarrowDetail(true)
  }

  const closeDetail = (): void => {
    if (detailRef.current) {
      detailScroll.current = detailRef.current.scrollTop
    }
    setNarrowDetail(false)
  }

  // The page is its own container: this view is mounted beside the worktree sidebar, so its width
  // is much smaller than the viewport's and a viewport breakpoint would keep the rail and the detail
  // pane side by side long after the pane stopped having room.
  return (
    <main className="@container/runs-page relative flex h-full min-h-0 flex-1 flex-col bg-background pt-5 text-foreground md:pt-6">
      <header
        className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 px-3 pb-3 md:px-5"
        style={{ paddingRight: 'max(0.75rem, var(--window-controls-width, 0px))' }}
      >
        <h1 className="shrink-0 text-base font-semibold leading-8">
          {translate('components.runs.title', 'Runs')}
        </h1>
        <span className="min-w-0 flex-1 truncate text-[11.5px] text-muted-foreground">
          {deps.hostLabel}
        </span>
        <InfoHint
          label={translate('components.runs.subtitleAbout', 'About this view')}
          text={translate(
            'components.runs.subtitleInfo',
            'Native Run state, observed directly — never cached or inferred.'
          )}
        />
        <button
          type="button"
          className="h-7 shrink-0 rounded-md border border-border/60 px-2 text-[12px] hover:bg-muted/40"
          onClick={deps.closePage}
        >
          {translate('components.runs.close', 'Close')}
        </button>
      </header>

      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-hidden px-3 pb-4 @[46rem]/runs-page:flex-row md:px-5">
        {/* Narrow panes hide the list once a detail is open; `hidden` is overridden back to `flex`
            at the two-column width. The list stays mounted either way, so its filter and scroll
            survive a trip to the detail and back. */}
        <aside
          ref={listRef}
          className={`${
            narrowDetail ? 'hidden' : 'flex'
          } min-h-0 w-full flex-1 flex-col gap-3 overflow-y-auto pr-1 scrollbar-sleek @[46rem]/runs-page:flex @[46rem]/runs-page:w-[310px] @[46rem]/runs-page:flex-none`}
          aria-label={translate(
            'components.runs.rail',
            'Trials and the Run catalogue on this host'
          )}
        >
          <Tabs
            value={railTab}
            onValueChange={(value) => selectRailTab(value as RailTab)}
            className="gap-3"
          >
            <TabsList
              aria-label={translate('components.runs.railTabs', 'Trials and Runs on this host')}
              className="grid w-full grid-cols-2 gap-0.5 rounded-md border border-input bg-input/30 p-0.5"
              data-runs-rail-tabs=""
            >
              <TabsTrigger
                value="trials"
                className="h-7 text-[12px]"
                data-runs-rail-tab="trials"
              >
                {translate('components.runs.railTrials', 'Peer Trials')}{' '}
                <span className="tabular-nums opacity-70">({entries.length})</span>
              </TabsTrigger>
              <TabsTrigger value="runs" className="h-7 text-[12px]" data-runs-rail-tab="runs">
                {translate('components.runs.railRuns', 'Runs')}{' '}
                <span className="tabular-nums opacity-70">({runs.length})</span>
              </TabsTrigger>
            </TabsList>

            {/* forceMount keeps both lists alive so each tab keeps its filter, pagination and
                scroll position; the inactive one is only hidden, never unmounted. */}
            <TabsContent
              value="trials"
              forceMount
              className={railTab === 'trials' ? 'flex flex-col' : 'hidden'}
            >
              <PeerTrialsList
                entries={entries}
                selectedLaunchId={selectedEntry?.launchId ?? null}
                onSelect={(launchId) => {
                  setTrialSelection(launchId)
                  setRailTab('trials')
                  openDetail()
                }}
                loading={loadingTrials}
                error={trialsError}
                nextCursor={nextTrialCursor}
                onRefresh={() => void loadTrials()}
                onLoadMore={() => {
                  if (nextTrialCursor) {
                    void loadTrials(nextTrialCursor)
                  }
                }}
              />
            </TabsContent>
            <TabsContent
              value="runs"
              forceMount
              className={railTab === 'runs' ? 'flex flex-col' : 'hidden'}
            >
              <RunsCatalogue
                runs={visibleRuns}
                loadedCount={runs.length}
                selectedRunId={selectedRun?.id ?? null}
                selectedRunChip={
                  selectedRunObservation ? boardStatusLabel(selectedRunObservation) : null
                }
                mentoredRunIds={mentoredRunIds}
                onSelect={(runId) => {
                  setRunSelection(runId)
                  setRailTab('runs')
                  openDetail()
                }}
                loading={loadingRuns}
                error={runsError}
                nextCursor={nextCursor}
                onRefresh={() => void loadRuns()}
                onLoadMore={() => {
                  if (nextCursor) {
                    void loadRuns(nextCursor)
                  }
                }}
                filter={runFilter}
                onFilterChange={setRunFilter}
              />
            </TabsContent>
          </Tabs>
        </aside>

        <section
          ref={detailRef}
          className={`${
            narrowDetail ? 'block' : 'hidden'
          } min-h-0 min-w-0 flex-1 overflow-y-auto pb-1 scrollbar-sleek @[46rem]/runs-page:block @[46rem]/runs-page:pl-1`}
          aria-label={translate('components.runs.detail.pane', 'Selected trial or Run')}
          data-runs-detail-pane=""
        >
          <div className="sticky top-0 z-10 mb-2 flex items-center gap-2 border-b border-border/60 bg-background/95 py-1.5 backdrop-blur @[46rem]/runs-page:hidden">
            <button
              type="button"
              className="h-7 rounded-md border border-border/60 px-2 text-[12px] hover:bg-muted/40"
              onClick={closeDetail}
              data-runs-back=""
            >
              {railTab === 'trials'
                ? translate('components.runs.backTrials', '← Back to Peer Trials')
                : translate('components.runs.backRuns', '← Back to Runs')}
            </button>
            <span className="ml-auto min-w-0 truncate font-mono text-[10.5px] text-muted-foreground">
              {selectedRun?.id ?? selectedEntry?.launchId ?? ''}
            </span>
          </div>

          {selectedRun ? (
            <RunDetailPane
              key={`${deps.hostLabel}:${selectedRun.id}`}
              run={selectedRun}
              hostLabel={deps.hostLabel}
              tab={activeTab}
              onSelectTab={selectDetailTab}
              observation={selectedRunObservation}
              mailbox={mailbox}
              pair={selectedPair}
              pairListKind={pairDirectory.kind}
              onRefreshMailbox={refreshMailbox}
              callBoardInspect={deps.callBoardInspect}
              callWorkerList={deps.callWorkerList}
              subscribeBoardRevision={deps.subscribeBoardRevision}
              onObservation={recordObservation}
              openTerminal={deps.openTerminal}
            />
          ) : selectedEntry ? (
            <PeerTrialDetail
              // The inner key on the panel's own root element does not reset this component's
              // `tab`/`pickedRunId`; the call-site key does. A different trial or host must start
              // on Overview with no remembered Board subject.
              key={`${deps.hostLabel}:${selectedEntry.launchId}`}
              entry={selectedEntry}
              status={trial.status}
              failure={trial.failure}
              reload={async () => {
                await Promise.all([trial.reload(), loadTrials()])
              }}
              callStop={deps.callPeerStop}
              callWorkerList={deps.callWorkerList}
              callBoardInspect={deps.callBoardInspect}
              subscribeBoardRevision={deps.subscribeBoardRevision}
              hostLabel={deps.hostLabel}
              onObservation={recordObservation}
              openTerminal={deps.openTerminal}
            />
          ) : (
            <p className="text-[12px] text-muted-foreground">
              {translate(
                'components.runs.detail.pick',
                'Select a trial or a Run to inspect it. Nothing is read until you do.'
              )}
            </p>
          )}
        </section>
      </div>
    </main>
  )
}
