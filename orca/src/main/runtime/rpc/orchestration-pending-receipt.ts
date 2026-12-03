// What a request whose receipt is still `pending` may be answered.
//
// A pending row means one of three real states: another attempt of the same request is in flight in this
// process, the previous process died between its durable claim and its receipt, or the method is one of
// the two that may safely resume. Only the last two can be decided here; joining the in-flight attempt
// needs the executor's own promise, so it stays there.
//
// Why a separate module: the executor is at its max-lines budget, and this is a self-contained concern —
// the refusal, its two codes and the effect-free checkpoint constant that only it reads.
import { isTerminalPromptMutation } from '../../../shared/orchestration-rpc-contract'
import { OrchestrationError } from '../orchestration/orchestration-error'

/** The checkpoint a local worker_done writes before its settlement, so a crash can tell it apart. */
export const EFFECT_FREE_WORKER_DONE_CHECKPOINT = JSON.stringify({
  pending: { effectFree: 'worker_done' }
})

export function isWorkerDoneSend(method: string, params: unknown): boolean {
  return (
    method === 'orchestration.send' &&
    Boolean(params) &&
    typeof params === 'object' &&
    !Array.isArray(params) &&
    (params as { type?: unknown }).type === 'worker_done'
  )
}

/**
 * The only pending receipt that may be resumed instead of refused: a worker_done whose checkpoint proves
 * its settlement transaction never committed (`operation_unknown` would strand a Task that is not
 * actually reported).
 */
export function isResumablePendingWorkerDone(
  method: string,
  params: unknown,
  receipt: string | null
): boolean {
  return isWorkerDoneSend(method, params) && receipt === EFFECT_FREE_WORKER_DONE_CHECKPOINT
}

/** The Dispatch a pending worker-start names, so the refusal can point at it instead of a bare retry. */
export function getPendingWorkerStartRecovery(
  method: string,
  receipt: string | null
): { dispatchId: string } | undefined {
  if (method !== 'orchestration.workerStart' || !receipt) {
    return undefined
  }
  try {
    const parsed = JSON.parse(receipt) as { accepted?: { dispatchId?: unknown } }
    return typeof parsed.accepted?.dispatchId === 'string'
      ? { dispatchId: parsed.accepted.dispatchId }
      : undefined
  } catch {
    return undefined
  }
}

/**
 * Refuse a pending receipt, or return for the one method that may resume.
 *
 * Never a retry: a pending row may already describe an effect, so the answer is `operation_unknown` with
 * the inspection step that settles it — except `orchestration.workerRelease`, which is idempotent, and an
 * effect-free worker_done checkpoint, both of which the caller resumes with the same request id.
 */
export function assertPendingReceiptRefused(
  method: string,
  params: unknown,
  receipt: string | null,
  requestId: string
): void {
  if (isTerminalPromptMutation(method, params)) {
    throw new OrchestrationError(
      'operation_unknown',
      `Terminal prompt ${requestId} may have reached its exact terminal incarnation before restart. It will not be sent again.`,
      { requestId }
    )
  }
  if (
    method === 'orchestration.workerRelease' ||
    isResumablePendingWorkerDone(method, params, receipt)
  ) {
    return
  }
  const recovery = getPendingWorkerStartRecovery(method, receipt)
  throw new OrchestrationError(
    'operation_unknown',
    recovery
      ? `Worker start ${requestId} was accepted as Dispatch ${recovery.dispatchId} before restart. Inspect that Dispatch; do not start another worker.`
      : `Mutation ${requestId} may have been accepted before restart. Retry inspection or recovery with the same request ID.`,
    recovery
      ? {
          requestId,
          dispatchId: recovery.dispatchId,
          recoveryCommand: `orca orchestration worker-show --dispatch ${recovery.dispatchId} --json`
        }
      : { requestId }
  )
}
