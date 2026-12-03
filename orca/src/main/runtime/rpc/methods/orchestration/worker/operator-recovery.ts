import { defineMethod, type RpcContext } from '../../../core'
import { OperatorRecoveryParams } from '../../../../../../shared/rpc-contract/orchestration-operator-recovery-params'
import { ORCHESTRATION_OPERATOR_RECOVERY_RUNTIME_CAPABILITY } from '../../../../../../shared/protocol-version'
import {
  authorizeStrictOperatorRecovery,
  type OperatorRecoveryAction,
  type StrictOperatorRecoveryAuthorization
} from '../../../strict-coordinator-operator-authority'
import { stopWorkerDispatch, type WorkerStopReceipt } from './worker-stop'
import { releaseWorkerDispatch } from './worker-release'
import type { WorkerReleaseReceipt } from './worker-release-completion'

/**
 * `settled` is the only outcome that may be read as "this resource is done"; `retained` is a
 * release decision that left the surface, and `unknown` is the honest answer when no positive
 * evidence arrived — including when the terminal close was accepted but never proven.
 */
export type OperatorRecoveryOutcome = 'settled' | 'retained' | 'unknown'

export type OperatorRecoveryReceipt = {
  capability: typeof ORCHESTRATION_OPERATOR_RECOVERY_RUNTIME_CAPABILITY
  action: OperatorRecoveryAction
  runId: string
  dispatchId: string
  outcome: OperatorRecoveryOutcome
  worker: WorkerStopReceipt | WorkerReleaseReceipt
  audit: {
    actionId: string
    actor: string
    reason: string
    callerClass: StrictOperatorRecoveryAuthorization['callerClass']
    coordinatorAuthority: StrictOperatorRecoveryAuthorization['coordinatorAuthority']
    mutationRequestId: string | null
    recordedAt: string
    completedAt: string
  }
}

function outcomeOf(
  action: OperatorRecoveryAction,
  worker: { state: string }
): OperatorRecoveryOutcome {
  if (action === 'stop') {
    return worker.state === 'stopped' ? 'settled' : 'unknown'
  }
  if (worker.state === 'released' || worker.state === 'already_released') {
    return 'settled'
  }
  return worker.state === 'retained' ? 'retained' : 'unknown'
}

async function runOperatorRecovery(
  params: unknown,
  ctx: RpcContext,
  action: OperatorRecoveryAction
): Promise<OperatorRecoveryReceipt> {
  const authorization = authorizeStrictOperatorRecovery(ctx, params, action)
  const db = ctx.runtime.getOrchestrationDb()
  // The audit intent is the first durable write: from here on the effect may exist even if this
  // call never reports back, so a retry observes instead of repeating.
  const recordedAt = db.recordStrictOperatorActionIntent(authorization)
  ctx.markMutationEffectPossible?.()
  const worker =
    action === 'stop'
      ? await stopWorkerDispatch(ctx.runtime, authorization.dispatchId, ctx.orchestrationMutation)
      : await releaseWorkerDispatch(
          ctx.runtime,
          authorization.dispatchId,
          ctx.orchestrationMutation
        )
  const completedAt = db.recordStrictOperatorActionOutcome(authorization, worker)
  return {
    capability: ORCHESTRATION_OPERATOR_RECOVERY_RUNTIME_CAPABILITY,
    action,
    runId: authorization.runId,
    dispatchId: authorization.dispatchId,
    outcome: outcomeOf(action, worker),
    worker,
    audit: {
      actionId: authorization.actionId,
      actor: authorization.actor,
      reason: authorization.reason,
      callerClass: authorization.callerClass,
      coordinatorAuthority: authorization.coordinatorAuthority,
      mutationRequestId: authorization.mutationRequestId,
      recordedAt,
      completedAt
    }
  }
}

export const ORCHESTRATION_OPERATOR_RECOVERY_METHODS = [
  defineMethod({
    name: 'orchestration.operatorStop',
    params: OperatorRecoveryParams,
    handler: (params, ctx) => runOperatorRecovery(params, ctx, 'stop')
  }),
  defineMethod({
    name: 'orchestration.operatorRelease',
    params: OperatorRecoveryParams,
    handler: (params, ctx) => runOperatorRecovery(params, ctx, 'release')
  })
]
