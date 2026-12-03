import React from 'react'
import { useAppStore } from '@/store'
import { callRuntimeRpc } from '@/runtime/runtime-rpc-client'
import { getActiveRuntimeTarget } from '@/runtime/runtime-client-target'
import type { PeerTrialStatusResult } from '../../../../shared/peer-trial'
import {
  readPeerLaunchReceipts,
  type PeerLaunchReceiptRecord
} from '../../../../shared/peer-launch-receipts'
import { ORCHESTRATION_RUN_PAGE_LIMIT } from '../../../../shared/orchestration-run-pagination'
import type { RunListWire, WorkerListWire } from '@/lib/runs-wire-types'
import { requestPeerTrialStop } from '@/lib/peer-launch-client'
import {
  createBoardInspectCall,
  createBoardRevisionSubscription,
  RunBoardPanel,
  type BoardInspectCall
} from './RunBoardPanel'
import { RunWorkersPanel, type WorkerListCall } from './RunWorkersPanel'
import { PeerTrialPanel, type PeerTrialStopCall } from './PeerTrialPanel'
import { PeerOverviewPanel } from './PeerOverviewPanel'
import { usePeerTrialStatus, type PeerTrialStatusCall } from '@/hooks/use-peer-trial-status'
import { translate } from '@/i18n/i18n'

/**
 * The Runs view: the minimum surfaces (D6, #141; design §3.5B) plus the full Overview (D7/M5,
 * §3.5C).
 *
 * Two separate authorities are shown, deliberately not fused:
 *
 * - a **trial header** per recorded launch, read from `peerStatus` (the bridge/Runner projection);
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
  callPeerStop: PeerTrialStopCall
  subscribeBoardRevision: (runId: string, listener: () => void) => () => void
  openTerminal: (handle: string) => void
  closePage: () => void
}

type RunTab = 'workers' | 'board'

export function RunsPageView(deps: RunsPageDeps): React.JSX.Element {
  const [runs, setRuns] = React.useState<RunListWire['runs']>([])
  const [nextCursor, setNextCursor] = React.useState<string | null>(null)
  const [loadingRuns, setLoadingRuns] = React.useState(false)
  const [runsError, setRunsError] = React.useState<string | null>(null)
  const [selectedRunId, setSelectedRunId] = React.useState<string | null>(null)
  const [selectedLaunchId, setSelectedLaunchId] = React.useState<string | null>(
    deps.receipts[0]?.launchId ?? null
  )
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

  React.useEffect(() => {
    void loadRuns()
  }, [loadRuns])

  const selectedReceipt =
    deps.receipts.find((receipt) => receipt.launchId === selectedLaunchId) ?? null
  const selectedRun = runs.find((run) => run.id === selectedRunId) ?? null
  const trial = usePeerTrialStatus(selectedReceipt?.launchId ?? '', deps.callPeerStatus)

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
        <section className="space-y-2">
          <h2 className="text-[12px] font-semibold uppercase tracking-wide text-muted-foreground">
            {translate('components.runs.trials.title', 'Peer trials launched here')}
          </h2>
          {deps.receipts.length === 0 ? (
            <p className="text-[12px] text-muted-foreground" data-runs-empty-trials="">
              {translate(
                'components.runs.trials.empty',
                'No Peer trial has been launched from this device yet. Start one from the workspace composer with the Peer Swarm mode; it is never derived from an existing Run.'
              )}
            </p>
          ) : (
            <div className="flex flex-wrap gap-1">
              {deps.receipts.map((receipt) => (
                <button
                  key={receipt.launchId}
                  type="button"
                  aria-pressed={receipt.launchId === selectedLaunchId}
                  className={`h-7 rounded-md border px-2 text-[12px] ${
                    receipt.launchId === selectedLaunchId
                      ? 'border-primary/60 bg-primary/10 font-medium'
                      : 'border-border/60 hover:bg-muted/40'
                  }`}
                  onClick={() => setSelectedLaunchId(receipt.launchId)}
                >
                  {receipt.trialId || receipt.launchId}
                </button>
              ))}
            </div>
          )}
          {selectedReceipt ? (
            <div className="space-y-2" key={selectedReceipt.launchId}>
              <PeerTrialPanel
                receipt={selectedReceipt}
                status={trial.status}
                failure={trial.failure}
                reload={trial.reload}
                callStop={deps.callPeerStop}
              />
              <PeerOverviewPanel
                launchId={selectedReceipt.launchId}
                overview={trial.status?.overview ?? null}
                statusFailure={trial.failure}
                callWorkerList={deps.callWorkerList}
                openTerminal={deps.openTerminal}
              />
            </div>
          ) : null}
        </section>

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
        schemaVersion: 1,
        launchId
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
      callPeerStop={callPeerStop}
      subscribeBoardRevision={subscribeBoardRevision}
      openTerminal={openTerminal}
      closePage={closePage}
    />
  )
}
