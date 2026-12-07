import React from 'react'
import { useAppStore } from '@/store'
import { callRuntimeRpc } from '@/runtime/runtime-rpc-client'
import { getActiveRuntimeTarget } from '@/runtime/runtime-client-target'
import {
  PEER_TRIAL_LIST_DEFAULT_LIMIT,
  PEER_TRIAL_SCHEMA_VERSION,
  type PeerTrialListResult,
  type PeerTrialStatusResult,
  type PeerTrialSummary
} from '../../../../shared/peer-trial'
import {
  readPeerLaunchReceipts,
  type PeerLaunchReceiptRecord
} from '../../../../shared/peer-launch-receipts'
import { ORCHESTRATION_RUN_PAGE_LIMIT } from '../../../../shared/orchestration-run-pagination'
import type { RunListWire, WorkerListWire } from '@/lib/runs-wire-types'
import { requestPeerTrialStop } from '@/lib/peer-launch-client'
import { mergePeerTrialEntries } from '@/lib/peer-trial-entries'
import type { BoardInspectCall, BoardObservation } from './RunBoardPanel'
import {
  createBoardInspectCall,
  createBoardRevisionSubscription
} from './board-inspect-transport'
import { boardStatusLabel } from './board-status-label'
import { RunDetailPane, type RunDetailTab } from './RunDetailPane'
import type { WorkerListCall } from './RunWorkersPanel'
import type { PeerTrialStopCall } from './PeerTrialPanel'
import { PeerTrialDetail, PeerTrialsList } from './PeerTrialsSection'
import { RunsCatalogue } from './RunsCatalogue'
import { usePeerTrialStatus, type PeerTrialStatusCall } from '@/hooks/use-peer-trial-status'
import { translate } from '@/i18n/i18n'

/**
 * The Runs view: a Board-first observation surface (§2–§3 of `docs/design/runs-page-ui.md`, #192)
 * over the minimum surfaces D6 (#141) and the full Overview D7/M5.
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
  callPeerStatus: PeerTrialStatusCall
  callPeerList: (args: { limit: number; cursor?: string }) => Promise<PeerTrialListResult>
  callPeerStop: PeerTrialStopCall
  subscribeBoardRevision: (runId: string, listener: () => void) => () => void
  openTerminal: (handle: string) => void
  closePage: () => void
}

/** A trial and a Run are two different subjects: the pane shows one of them, never both fused. */
type Selection = { kind: 'trial'; launchId: string } | { kind: 'run'; runId: string } | null

/** The catalogue is a convenience list, not the trial's authority: 15 s is a hint to re-read. */
const TRIAL_LIST_REFRESH_MS = 15_000

export function RunsPageView(deps: RunsPageDeps): React.JSX.Element {
  const [runs, setRuns] = React.useState<RunListWire['runs']>([])
  const [nextCursor, setNextCursor] = React.useState<string | null>(null)
  const [loadingRuns, setLoadingRuns] = React.useState(false)
  const [runsError, setRunsError] = React.useState<string | null>(null)
  const [hostTrials, setHostTrials] = React.useState<PeerTrialSummary[]>([])
  const [nextTrialCursor, setNextTrialCursor] = React.useState<string | null>(null)
  const [loadingTrials, setLoadingTrials] = React.useState(false)
  const [trialsError, setTrialsError] = React.useState<string | null>(null)
  const [selection, setSelection] = React.useState<Selection>(null)
  const [tab, setTab] = React.useState<RunDetailTab>('board')
  const [runFilter, setRunFilter] = React.useState('')
  const [observation, setObservation] = React.useState<BoardObservation | null>(null)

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

  // A different execution host is a different catalogue: no observation crosses over. The ref
  // compares hosts, so a re-render that only re-creates the injected deps is not a host switch.
  const hostLabel = deps.hostLabel
  const lastHostRef = React.useRef(hostLabel)
  React.useEffect(() => {
    if (lastHostRef.current === hostLabel) {
      return
    }
    lastHostRef.current = hostLabel
    setRuns([])
    setNextCursor(null)
    setRunsError(null)
    setHostTrials([])
    setNextTrialCursor(null)
    setTrialsError(null)
    setSelection(null)
    setObservation(null)
    setRunFilter('')
    void loadRuns()
    void loadTrials()
  }, [hostLabel, loadRuns, loadTrials])

  const entries = React.useMemo(
    () => mergePeerTrialEntries(deps.receipts, hostTrials),
    [deps.receipts, hostTrials]
  )

  // Select a trial once there is one; drop a selection these reads no longer list. A selected Run
  // is never replaced by a trial refresh — the detail pane would jump away from what was opened.
  React.useEffect(() => {
    setSelection((current) => {
      if (current?.kind === 'run') {
        return runs.some((run) => run.id === current.runId) ? current : null
      }
      if (current?.kind === 'trial') {
        return entries.some((entry) => entry.launchId === current.launchId)
          ? current
          : entries.length > 0
            ? { kind: 'trial', launchId: entries[0].launchId }
            : null
      }
      return entries.length > 0 ? { kind: 'trial', launchId: entries[0].launchId } : null
    })
  }, [entries, runs])

  const selectedLaunchId = selection?.kind === 'trial' ? selection.launchId : null
  const selectedRunId = selection?.kind === 'run' ? selection.runId : null
  const selectedEntry =
    entries.find((entry) => entry.launchId === selectedLaunchId) ?? null
  const selectedRun = runs.find((run) => run.id === selectedRunId) ?? null
  const trial = usePeerTrialStatus(selectedLaunchId ?? '', deps.callPeerStatus)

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
    observation && selectedRunId !== null && observation.runId === selectedRunId
      ? observation
      : null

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
          {translate(
            'components.runs.subtitle',
            'Native Run state, observed — nothing here is cached or inferred'
          )}{' '}
          · {deps.hostLabel}
        </span>
        <button
          type="button"
          className="ml-auto h-7 shrink-0 rounded-md border border-border/60 px-2 text-[12px] hover:bg-muted/40"
          onClick={deps.closePage}
        >
          {translate('components.runs.close', 'Close')}
        </button>
      </header>

      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-3 pb-4 scrollbar-sleek @[46rem]/runs-page:flex-row @[46rem]/runs-page:overflow-hidden md:px-5">
        <aside
          className="flex w-full shrink-0 flex-col gap-4 @[46rem]/runs-page:w-[310px] @[46rem]/runs-page:overflow-y-auto @[46rem]/runs-page:pr-1 scrollbar-sleek"
          aria-label={translate(
            'components.runs.rail',
            'Trials and the Run catalogue on this host'
          )}
        >
          <PeerTrialsList
            entries={entries}
            selectedLaunchId={selectedLaunchId}
            onSelect={(launchId) => setSelection({ kind: 'trial', launchId })}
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
          <RunsCatalogue
            runs={visibleRuns}
            loadedCount={runs.length}
            selectedRunId={selectedRunId}
            selectedRunChip={
              selectedRunObservation ? boardStatusLabel(selectedRunObservation) : null
            }
            onSelect={(runId) => {
              setSelection({ kind: 'run', runId })
              setTab('board')
            }}
            loading={loadingRuns}
            error={runsError}
            nextCursor={nextCursor}
            onLoadMore={() => {
              if (nextCursor) {
                void loadRuns(nextCursor)
              }
            }}
            filter={runFilter}
            onFilterChange={setRunFilter}
          />
        </aside>

        <section
          className="min-w-0 flex-1 pb-1 @[46rem]/runs-page:overflow-y-auto @[46rem]/runs-page:pl-1 scrollbar-sleek"
          aria-label={translate('components.runs.detail.pane', 'Selected trial or Run')}
          data-runs-detail-pane=""
        >
          {selectedRun ? (
            <RunDetailPane
              run={selectedRun}
              hostLabel={deps.hostLabel}
              tab={tab}
              onSelectTab={setTab}
              observation={selectedRunObservation}
              callBoardInspect={deps.callBoardInspect}
              callWorkerList={deps.callWorkerList}
              subscribeBoardRevision={deps.subscribeBoardRevision}
              onObservation={recordObservation}
              openTerminal={deps.openTerminal}
            />
          ) : selectedEntry ? (
            <PeerTrialDetail
              entry={selectedEntry}
              status={trial.status}
              failure={trial.failure}
              reload={async () => {
                await Promise.all([trial.reload(), loadTrials()])
              }}
              callStop={deps.callPeerStop}
              callWorkerList={deps.callWorkerList}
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

/** Store + runtime wiring. Everything observable is injected in `RunsPageView` for tests. */
export default function RunsPage(): React.JSX.Element {
  const settings = useAppStore((state) => state.settings)
  const closePage = useAppStore((state) => state.closeRunsPage)
  const setActiveView = useAppStore((state) => state.setActiveView)
  const target = React.useMemo(() => getActiveRuntimeTarget(settings), [settings])
  const receipts = React.useMemo(
    () => readPeerLaunchReceipts(settings?.peerLaunchReceipts),
    [settings?.peerLaunchReceipts]
  )
  const call = React.useCallback(
    <TResult,>(method: string, params?: unknown): Promise<TResult> =>
      callRuntimeRpc<TResult>(target, method, params, { timeoutMs: 20_000 }),
    [target]
  )
  const callRunList = React.useCallback(
    (args: { limit: number; cursor?: string }) => call<RunListWire>('orchestration.runList', args),
    [call]
  )
  const callWorkerList = React.useCallback(
    (args: { run: string; cursor?: string; limit?: number }) =>
      call<WorkerListWire>('orchestration.workerList', {
        run: args.run,
        paginate: true,
        ...(args.cursor ? { cursor: args.cursor } : {}),
        ...(args.limit ? { limit: args.limit } : {})
      }),
    [call]
  )
  const callBoardInspect = React.useMemo(() => createBoardInspectCall(call), [call])
  const callPeerStatus = React.useCallback(
    async (launchId: string) =>
      call<PeerTrialStatusResult>('orchestration.peerStatus', {
        schemaVersion: PEER_TRIAL_SCHEMA_VERSION,
        launchId
      }),
    [call]
  )
  const callPeerList = React.useCallback(
    (args: { limit: number; cursor?: string }) =>
      call<PeerTrialListResult>('orchestration.peerList', {
        schemaVersion: PEER_TRIAL_SCHEMA_VERSION,
        limit: args.limit,
        ...(args.cursor ? { cursor: args.cursor } : {})
      }),
    [call]
  )
  const callPeerStop = React.useCallback(
    async (launchId: string, reason: string) => requestPeerTrialStop({ target, launchId, reason }),
    [target]
  )
  const subscribeBoardRevision = React.useMemo(() => createBoardRevisionSubscription(), [])
  const openTerminal = React.useCallback(
    (handle: string) => {
      void call('terminal.focus', { terminal: handle, navigation: 'host' })
        .catch(() => undefined)
        .then(() => setActiveView('terminal'))
    },
    [call, setActiveView]
  )

  return (
    <RunsPageView
      hostLabel={
        target.kind === 'local'
          ? translate('components.runs.hostLocal', 'local execution host')
          : translate('components.runs.hostPaired', 'paired runtime {{value0}}', {
              value0: target.environmentId
            })
      }
      receipts={receipts}
      callRunList={callRunList}
      callWorkerList={callWorkerList}
      callBoardInspect={callBoardInspect}
      callPeerStatus={callPeerStatus}
      callPeerList={callPeerList}
      callPeerStop={callPeerStop}
      subscribeBoardRevision={subscribeBoardRevision}
      openTerminal={openTerminal}
      closePage={closePage}
    />
  )
}
