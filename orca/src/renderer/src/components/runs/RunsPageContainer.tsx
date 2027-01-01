import React from 'react'
import { useAppStore } from '@/store'
import { callRuntimeRpc } from '@/runtime/runtime-rpc-client'
import { getActiveRuntimeTarget } from '@/runtime/runtime-client-target'
import {
  PEER_TRIAL_SCHEMA_VERSION,
  type PeerTrialListResult,
  type PeerTrialStatusResult
} from '../../../../shared/peer-trial'
import { readPeerLaunchReceipts } from '../../../../shared/peer-launch-receipts'
import type { RunListWire, WorkerListWire } from '@/lib/runs-wire-types'
import { listRuntimeMentoredPairs } from '@/lib/mentor-pair-persistence'
import { requestPeerTrialStop } from '@/lib/peer-launch-client'
import { createBoardInspectCall, createBoardRevisionSubscription } from './board-inspect-transport'
import { RunsPageView } from './RunsPage'
import { translate } from '@/i18n/i18n'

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
  const callInbox = React.useCallback(
    (args: { run: string; limit?: number }) =>
      call<{ messages?: unknown }>('orchestration.inbox', {
        run: args.run,
        limit: args.limit ?? 200
      }),
    [call]
  )
  const callMentoredPairList = React.useCallback(() => listRuntimeMentoredPairs(target), [target])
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
      callInbox={callInbox}
      callMentoredPairList={callMentoredPairList}
      callPeerStatus={callPeerStatus}
      callPeerList={callPeerList}
      callPeerStop={callPeerStop}
      subscribeBoardRevision={subscribeBoardRevision}
      openTerminal={openTerminal}
      closePage={closePage}
    />
  )
}
