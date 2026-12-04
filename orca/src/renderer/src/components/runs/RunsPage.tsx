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
import {
  createBoardInspectCall,
  createBoardRevisionSubscription,
  RunBoardPanel,
  type BoardInspectCall
} from './RunBoardPanel'
import { RunWorkersPanel, type WorkerListCall } from './RunWorkersPanel'
import type { PeerTrialStopCall } from './PeerTrialPanel'
import { PeerTrialsSection } from './PeerTrialsSection'
import { usePeerTrialStatus, type PeerTrialStatusCall } from '@/hooks/use-peer-trial-status'
import { translate } from '@/i18n/i18n'

/**
 * The Runs view: the minimum surfaces (D6, #141; design §3.5B) plus the full Overview (D7/M5,
 * §3.5C).
 *
 * Two separate authorities are shown, deliberately not fused:
 *
 * - the **trials this host recorded**, read from `orchestration.peerList` and merged with this
 *   device's own receipts, each row's projection read from `peerStatus`;
 * - a **Run catalogue** read from `runList`, with per-Run Workers and Board tabs.
 *
 * The bridge projects trial counts, not the Run ids a trial created, and `runList` carries no trial
 * attribution. So the catalogue is the host's Runs, not a per-trial filter — inventing the mapping
 * from timestamps or objectives would be exactly the renderer-side inference §3.5B forbids. The
 * gap is stated in the page and in the reference document.
 *
 * The launch's projection is polled **once** by this page and handed to both panels, so the trial
 * header and the Overview cannot disagree about the same trial.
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

type RunTab = 'workers' | 'board'

/** The catalogue is a convenience list, not the trial's authority: 15 s is a hint to re-read. */
const TRIAL_LIST_REFRESH_MS = 15_000

export function RunsPageView(deps: RunsPageDeps): React.JSX.Element {
  const [runs, setRuns] = React.useState<RunListWire['runs']>([])
  const [nextCursor, setNextCursor] = React.useState<string | null>(null)
  const [loadingRuns, setLoadingRuns] = React.useState(false)
  const [runsError, setRunsError] = React.useState<string | null>(null)
  const [selectedRunId, setSelectedRunId] = React.useState<string | null>(null)
  const [hostTrials, setHostTrials] = React.useState<PeerTrialSummary[]>([])
  const [nextTrialCursor, setNextTrialCursor] = React.useState<string | null>(null)
  const [loadingTrials, setLoadingTrials] = React.useState(false)
  const [trialsError, setTrialsError] = React.useState<string | null>(null)
  const [selectedLaunchId, setSelectedLaunchId] = React.useState<string | null>(null)
  const [tab, setTab] = React.useState<RunTab>('workers')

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

  const entries = React.useMemo(
    () => mergePeerTrialEntries(deps.receipts, hostTrials),
    [deps.receipts, hostTrials]
  )

  // Select a trial once there is one, and replace a selection that this refresh no longer lists.
  React.useEffect(() => {
    if (entries.length === 0) {
      if (selectedLaunchId !== null) {
        setSelectedLaunchId(null)
      }
      return
    }
    if (!entries.some((entry) => entry.launchId === selectedLaunchId)) {
      setSelectedLaunchId(entries[0].launchId)
    }
  }, [entries, selectedLaunchId])

  const selectedEntry =
    entries.find((entry) => entry.launchId === selectedLaunchId) ?? null
  const selectedRun = runs.find((run) => run.id === selectedRunId) ?? null
  const trial = usePeerTrialStatus(selectedEntry?.launchId ?? '', deps.callPeerStatus)

  return (
    <main className="relative flex h-full min-h-0 flex-1 flex-col bg-background pt-5 text-foreground md:pt-6">
      <header
        className="flex shrink-0 items-center gap-2 px-3 pb-3 md:px-5"
        style={{ paddingRight: 'max(0.75rem, var(--window-controls-width, 0px))' }}
      >
        <h1 className="truncate text-base font-semibold leading-8">
          {translate('components.runs.title', 'Runs')}
        </h1>
        <span className="text-[11.5px] text-muted-foreground">
          {translate(
            'components.runs.subtitle',
            'Native Run state, observed — nothing here is cached or inferred'
          )}{' '}
          · {deps.hostLabel}
        </span>
        <button
          type="button"
          className="ml-auto h-7 rounded-md border border-border/60 px-2 text-[12px] hover:bg-muted/40"
          onClick={deps.closePage}
        >
          {translate('components.runs.close', 'Close')}
        </button>
      </header>

      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-3 pb-4 md:px-5 scrollbar-sleek">
        <PeerTrialsSection
          entries={entries}
          selectedLaunchId={selectedLaunchId}
          onSelect={setSelectedLaunchId}
          loading={loadingTrials}
          error={trialsError}
          nextCursor={nextTrialCursor}
          onRefresh={() => void loadTrials()}
          onLoadMore={() => {
            if (nextTrialCursor) {
              void loadTrials(nextTrialCursor)
            }
          }}
          selectedEntry={selectedEntry}
          status={trial.status}
          failure={trial.failure}
          reload={async () => {
            await Promise.all([trial.reload(), loadTrials()])
          }}
          callStop={deps.callPeerStop}
          callWorkerList={deps.callWorkerList}
          openTerminal={deps.openTerminal}
        />

        <section className="flex min-h-0 flex-1 flex-col gap-2">
          <h2 className="text-[12px] font-semibold uppercase tracking-wide text-muted-foreground">
            {translate('components.runs.catalogue.title', 'Run catalogue on this host')}
          </h2>
          <p className="text-[11.5px] text-muted-foreground">
            {translate(
              'components.runs.catalogue.note',
              'A trial reports counts, not its Run ids, so this list is not filtered by trial. Selecting a Run reads its Workers and Board directly.'
            )}
          </p>
          {runsError ? (
            <p className="rounded-md border border-destructive/40 bg-destructive/5 px-2 py-1.5 text-[12px] text-destructive">
              {translate('components.runs.catalogue.failed', 'Could not read Runs: {{value0}}', {
                value0: runsError
              })}
            </p>
          ) : null}
          <div className="flex min-h-0 flex-1 gap-3">
            <ul
              className="w-64 shrink-0 space-y-1 overflow-y-auto scrollbar-sleek"
              data-runs-catalogue=""
            >
              {runs.map((run) => (
                <li key={run.id}>
                  <button
                    type="button"
                    aria-pressed={run.id === selectedRunId}
                    className={`w-full rounded-md border px-2 py-1.5 text-left ${
                      run.id === selectedRunId
                        ? 'border-primary/60 bg-primary/10'
                        : 'border-border/60 hover:bg-muted/40'
                    }`}
                    onClick={() => setSelectedRunId(run.id)}
                  >
                    <span className="block truncate text-[12.5px] font-medium">
                      {run.objective?.trim() || run.id}
                    </span>
                    <span className="block truncate text-[11px] text-muted-foreground">
                      {run.id} · {run.created_at ?? '—'}
                    </span>
                  </button>
                </li>
              ))}
              {runs.length === 0 && !loadingRuns ? (
                <li className="text-[12px] text-muted-foreground">
                  {translate('components.runs.catalogue.empty', 'This host has no Runs.')}
                </li>
              ) : null}
              {nextCursor ? (
                <li>
                  <button
                    type="button"
                    disabled={loadingRuns}
                    className="h-7 w-full rounded-md border border-border/60 px-2 text-[12px] hover:bg-muted/40 disabled:opacity-50"
                    onClick={() => void loadRuns(nextCursor)}
                  >
                    {translate('components.runs.catalogue.loadMore', 'Load more Runs')}
                  </button>
                </li>
              ) : null}
            </ul>

            <div className="min-w-0 flex-1">
              {selectedRun ? (
                <div className="space-y-2" data-runs-detail={selectedRun.id}>
                  <div
                    role="tablist"
                    aria-label={translate('components.runs.detail.tabs', 'Run detail')}
                    className="flex gap-0.5 rounded-md border border-input bg-input/30 p-0.5"
                  >
                    {(['workers', 'board'] as const).map((value) => (
                      <button
                        key={value}
                        type="button"
                        role="tab"
                        aria-selected={tab === value}
                        className={`h-7 flex-1 rounded-[5px] text-[12.5px] ${
                          tab === value
                            ? 'bg-primary font-medium text-primary-foreground'
                            : 'text-muted-foreground hover:text-foreground'
                        }`}
                        onClick={() => setTab(value)}
                      >
                        {value === 'workers'
                          ? translate('components.runs.detail.workers', 'Workers')
                          : translate('components.runs.detail.board', 'Board')}
                      </button>
                    ))}
                  </div>
                  {tab === 'workers' ? (
                    <RunWorkersPanel
                      key={`${selectedRun.id}-workers`}
                      runId={selectedRun.id}
                      callList={deps.callWorkerList}
                      onOpenTerminal={deps.openTerminal}
                    />
                  ) : (
                    <RunBoardPanel
                      key={`${selectedRun.id}-board`}
                      runId={selectedRun.id}
                      callInspect={deps.callBoardInspect}
                      subscribeToRevision={deps.subscribeBoardRevision}
                    />
                  )}
                </div>
              ) : (
                <p className="text-[12px] text-muted-foreground">
                  {translate('components.runs.detail.pick', 'Select a Run to inspect it.')}
                </p>
              )}
            </div>
          </div>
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
