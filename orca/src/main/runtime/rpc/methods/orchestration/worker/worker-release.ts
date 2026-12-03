import { OrchestrationError } from '../../../../orchestration/orchestration-error'
import {
  resolveWorkerTerminalUserInputClaim,
  retainedRecovery,
  workerTerminalSurfaceFromEffects,
  type WorkerTerminalSurface
} from '../../../../orchestration/worker-terminal-ownership'
import { defineMethod, type RpcContext } from '../../../core'
import type { OrcaRuntimeService } from '../../../../orca-runtime'
import { releaseFederatedWorker } from '../federation/federated-worker-release'
import { ORCHESTRATION_WORKER_LIST_METHOD } from './worker-list-method'
import { resolvePinnedFederatedServer } from './worker-observation'
import {
  archiveSummary,
  completeWorkerTerminalRelease,
  type WorkerReleaseReceipt
} from './worker-release-completion'
import { WorkerDispatchParams, WorkerRetainParams } from './worker-release-schemas'
import { OrchestrationWorkerTerminalUserInputParams } from '../../../../../../shared/rpc-contract/orchestration-worker-release-params'

/**
 * One release completion for the Run owner and the audited operator fallback (issue #148), so
 * `retained`, `release_pending` and `release_unknown` keep meaning exactly what they meant before.
 */
export async function releaseWorkerDispatch(
  runtime: OrcaRuntimeService,
  dispatchId: string,
  orchestrationMutation: RpcContext['orchestrationMutation']
): Promise<WorkerReleaseReceipt> {
  const db = runtime.getOrchestrationDb()
  const federated = db.getFederatedDispatch(dispatchId)
  if (federated) {
    if (!orchestrationMutation) {
      throw new OrchestrationError(
        'invalid_argument',
        'Remote worker-release requires a durable retry request.'
      )
    }
    return releaseFederatedWorker({
      runtime,
      server: resolvePinnedFederatedServer(runtime, federated),
      federated,
      dispatchId,
      requestId: orchestrationMutation.requestId
    })
  }
  // A pane mounted on that handle right now outranks the creation snapshot: without this the
  // request stage corrected a legacy claim to disposable and closed a pane a human was typing
  // in (W11 probe D). The DB layer holds no runtime, so it is handed the two lookups here.
  const requested = db.requestWorkerTerminalRelease(dispatchId, runtime)
  if (requested.disposition === 'already_released') {
    return {
      dispatchId,
      state: 'already_released',
      processAction: 'none',
      archive: archiveSummary(requested.resource)
    }
  }
  if (requested.disposition === 'retained') {
    const resource = requested.resource
    // The surface is creation-time evidence the receipt needs as much as the completion path
    // does: `user_takeover` on an undiscoverable row must not be told "close that pane yourself"
    // when the record says no Orca window ever hosted it (R5 §7.2-1).
    const surface: WorkerTerminalSurface = resource
      ? workerTerminalSurfaceFromEffects(
          db.getWorkerDispatch(resource.owner_dispatch_id)?.effects,
          resource.terminal_handle
        )
      : 'unknown'
    const processIncarnation = resource?.process_incarnation
    if (
      processIncarnation &&
      (await runtime.inspectTerminalProcessIncarnationLiveness(
        processIncarnation,
        resource.host_scope
      )) === 'exited'
    ) {
      const reconciled = db.settleDeadWorkerTerminalRelease({
        requestingDispatchId: dispatchId,
        resourceId: resource.id,
        processIncarnation
      })
      if (reconciled.disposition === 'released') {
        runtime.notifyMessageArrived(`dispatch:${dispatchId}`, 'status')
        return {
          dispatchId,
          state: 'released',
          processAction: 'none',
          archive: archiveSummary(reconciled.resource)
        }
      }
    }
    return {
      dispatchId,
      state: 'retained',
      reason: requested.reason,
      processAction: 'none',
      archive: archiveSummary(resource),
      // A retained release that closes nothing must name the reason-specific way out; without
      // this the receipt was `processAction: none` plus a label (issue #69).
      recovery: retainedRecovery(dispatchId, requested.reason, surface)
    }
  }
  return completeWorkerTerminalRelease({
    runtime,
    db,
    dispatchId,
    resource: requested.resource
  })
}

export const ORCHESTRATION_WORKER_RELEASE_METHODS = [
  defineMethod({
    name: 'orchestration.workerRelease',
    params: WorkerDispatchParams,
    handler: (params, { runtime, orchestrationMutation }) =>
      releaseWorkerDispatch(runtime, params.dispatch, orchestrationMutation)
  }),
  defineMethod({
    name: 'orchestration.workerRetain',
    params: WorkerRetainParams,
    handler: (params, { runtime }) => {
      const db = runtime.getOrchestrationDb()
      const retained = db.retainWorkerTerminalResource(params.dispatch)
      if (retained.disposition === 'already_released') {
        return {
          dispatchId: params.dispatch,
          state: 'already_released' as const,
          processAction: 'none' as const,
          archive: archiveSummary(retained.resource)
        }
      }
      if (retained.disposition === 'no_owned_resource') {
        return {
          dispatchId: params.dispatch,
          state: 'retained' as const,
          reason: 'no_owned_resource' as const,
          processAction: 'none' as const,
          archive: null
        }
      }
      if (retained.disposition === 'release_committed') {
        const unknown = retained.resource.release_state === 'unknown'
        return {
          dispatchId: params.dispatch,
          state: unknown ? ('release_unknown' as const) : ('release_pending' as const),
          processAction: 'none' as const,
          archive: archiveSummary(retained.resource),
          ...(retained.resource.release_error
            ? { lastError: retained.resource.release_error }
            : {}),
          recovery:
            'Terminal release was already committed and could not be changed to retained; inspect worker-show before taking further action.'
        }
      }
      return {
        dispatchId: params.dispatch,
        state: 'retained' as const,
        reason: 'user_requested' as const,
        processAction: 'none' as const,
        archive: archiveSummary(retained.resource)
      }
    }
  }),
  ORCHESTRATION_WORKER_LIST_METHOD,
  defineMethod({
    name: 'orchestration.workerTerminalUserInput',
    // `sessionId` addresses a worker that IS a structured agent session. Its pane key is a random
    // identity credential that never leaves main, so the caller names the session and the owning
    // runtime resolves it — a renderer echoing the pane key back would make it learnable.
    params: OrchestrationWorkerTerminalUserInputParams,
    // Real user keystrokes durably relinquish orchestration ownership on the owning runtime, so
    // restarts, SSH drops, remote viewing, and renderer remounts cannot erase the takeover.
    handler: (params, { runtime, clientKind }) => {
      // Which evidence named the pane decides whether this claim may overrule the creation
      // snapshot: a pane key the renderer named is a mounted pane (a pane key is a credential that
      // never leaves main), while main reverse-resolving the public `terminal` handle is not — and
      // a takeover that is discarded silently closes a pane a human is typing in (issue #69).
      // A structured worker reports by session id; it has no pane of its own to name.
      //
      // The phone is the caller that has first-hand evidence but no pane key to show for it: it only
      // ever learns a `terminal` handle, so a handle-addressed claim from a paired device's own
      // authenticated connection is the phone's keystroke and must not be discounted (R5 probe B' —
      // that discount is what closed panes phone users were typing in). `clientKind` is derived from
      // the authenticated device scope at the transport boundary, so no caller can forge it by
      // setting a param, and the claim is only first-hand while a *live* pane still backs the handle.
      const claim = resolveWorkerTerminalUserInputClaim(params, runtime, {
        mobileClient: clientKind === 'mobile'
      })
      const changed = claim
        ? runtime.getOrchestrationDb().markWorkerTerminalUserOwned(claim.paneKey, claim)
        : 0
      return { changed }
    }
  })
]
