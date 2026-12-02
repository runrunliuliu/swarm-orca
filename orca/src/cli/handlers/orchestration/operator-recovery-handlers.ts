import type { CommandHandler } from '../../dispatch'
import { printResult } from '../../format'
import { getRequiredStringFlag } from '../../flags'
import { callOrchestrationMutation } from './mutation-request'

/** The runtime's audited fallback receipt (issue #148); `unknown` is a verdict, not a retry hint. */
export type OperatorRecoveryReceipt = {
  capability: string
  action: 'stop' | 'release'
  runId: string
  dispatchId: string
  outcome: 'settled' | 'retained' | 'unknown'
  worker: { state: string; processAction?: string; lastError?: string | null; recovery?: string }
  audit: {
    actionId: string
    actor: string
    reason: string
    callerClass: string
    coordinatorAuthority: string
    mutationRequestId: string | null
    recordedAt: string
    completedAt: string
  }
}

function operatorScopeFlags(flags: Map<string, string | boolean>) {
  return {
    run: getRequiredStringFlag(flags, 'run'),
    dispatch: getRequiredStringFlag(flags, 'dispatch'),
    operatorScope: {
      actor: getRequiredStringFlag(flags, 'actor'),
      reason: getRequiredStringFlag(flags, 'reason')
    }
  }
}

async function runOperatorRecovery(
  flags: Map<string, string | boolean>,
  client: Parameters<CommandHandler>[0]['client'],
  json: boolean,
  method: 'orchestration.operatorStop' | 'orchestration.operatorRelease'
): Promise<void> {
  const result = await callOrchestrationMutation<OperatorRecoveryReceipt>(
    client,
    flags,
    method,
    operatorScopeFlags(flags)
  )
  // Why: an unproven stop/release is the failure this command exists to report, not a success.
  if (result.result.outcome === 'unknown') {
    process.exitCode = 1
  }
  printResult(result, json, (value) => {
    const process = value.worker.processAction ? ` process=${value.worker.processAction}` : ''
    const error = value.worker.lastError ? `\n${value.worker.lastError}` : ''
    const recovery = value.worker.recovery ? `\n${value.worker.recovery}` : ''
    return (
      `Operator ${value.action} for Run ${value.runId} dispatch ${value.dispatchId}: ` +
      `${value.outcome} (worker ${value.worker.state}${process})` +
      `${error}${recovery}\n` +
      `Audit ${value.audit.actionId}: actor=${value.audit.actor} ` +
      `coordinator=${value.audit.coordinatorAuthority} at ${value.audit.completedAt}`
    )
  })
}

export const ORCHESTRATION_OPERATOR_RECOVERY_HANDLERS: Record<string, CommandHandler> = {
  'orchestration operator-stop': ({ flags, client, json }) =>
    runOperatorRecovery(flags, client, json, 'orchestration.operatorStop'),
  'orchestration operator-release': ({ flags, client, json }) =>
    runOperatorRecovery(flags, client, json, 'orchestration.operatorRelease')
}
