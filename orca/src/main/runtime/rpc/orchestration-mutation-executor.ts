import {
  isDescriptorReceiptMutation,
  isDurableMutation,
  isTerminalPromptMutation
} from '../../../shared/orchestration-rpc-contract'
import type { OrcaRuntimeService } from '../orca-runtime'
import type { OrcaSessionId } from '../../../shared/orca-session-address'
import { OrchestrationError } from '../orchestration/orchestration-error'
import { assertPendingReceiptRefused } from './orchestration-pending-receipt'
import type { RpcRequest } from './core'
import {
  assertStrictCoordinator,
  assertStrictReplayRecipient
} from './strict-coordinator-authority'
import {
  attachMutationReceipt,
  EFFECT_FREE_WORKER_DONE_CHECKPOINT,
  hashCanonical,
  isResumablePendingWorkerDone,
  markReplayedPromptIncarnationReplaced,
  readPromptBasePayloadHash,
  readPromptBindingPayloadHash,
  replayStableCallerParams,
  readMutationReplayNudge,
  preserveMutationReplayNudge,
  stripMutationReplayNudge,
  shouldObserveCompletedMutation
} from './orchestration-mutation-receipt'

export {
  fingerprintAuthenticatedPairingCredential,
  readMutationReplayNudge,
  readWorkerDoneReplayNudge,
  stripMutationReplayNudge
} from './orchestration-mutation-receipt'

export type DurableMutationInvocation = {
  identity: {
    callerFingerprint: string
    requestId: string
    method: string
    payloadHash: string
  }
  recordReceipt: (receipt: unknown) => void
  markWorkerDoneEffectFree: () => void
  markEffectPossible: () => void
  replayedReceipt?: unknown
}

type InFlightMutation = {
  method: string
  payloadHash: string
  promise: Promise<unknown>
}

export class OrchestrationMutationExecutor {
  private readonly inFlight = new Map<string, InFlightMutation>()

  constructor(private readonly runtime: OrcaRuntimeService) {}

  async run(
    request: RpcRequest,
    params: unknown,
    invoke: (mutation?: DurableMutationInvocation) => unknown,
    callerFingerprintOverride?: string,
    /** The resolved session's Orca session id; it joins the payload so another caller cannot replay it. */
    callerOrcaSessionId?: OrcaSessionId
  ): Promise<unknown> {
    const requestId = request.orchestrationRequestId
    if (!requestId || !isDurableMutation(request.method, params)) {
      return await invoke()
    }
    const callerFingerprint =
      callerFingerprintOverride ?? this.getLocalAuthenticatedCallerFingerprint()
    const stableParams = replayStableCallerParams(this.runtime, params, callerOrcaSessionId)
    const basePayloadHash = hashCanonical({ method: request.method, params: stableParams })
    const key = `${callerFingerprint}:${requestId}`
    const db = this.runtime.getOrchestrationDb()
    const isPromptMutation = isTerminalPromptMutation(request.method, params)
    // A Board list/read receipt is an access descriptor, never the page it returned (§5.3). Every branch
    // that would otherwise replace the handler-recorded receipt with the response checks this.
    const descriptorReceipt = isDescriptorReceiptMutation(request.method)
    const existingPromptReceipt = isPromptMutation
      ? db.getMutationReceipt(callerFingerprint, requestId)
      : undefined
    if (
      existingPromptReceipt &&
      (existingPromptReceipt.method !== request.method ||
        readPromptBasePayloadHash(existingPromptReceipt.payload_hash) !== basePayloadHash)
    ) {
      throw new OrchestrationError(
        'request_mismatch',
        `Mutation request ${requestId} was already used with different input.`
      )
    }
    const recordedPromptBindingHash = existingPromptReceipt
      ? readPromptBindingPayloadHash(existingPromptReceipt.payload_hash)
      : null
    // The recorded observation is only true while the prompt's terminal incarnation survives, so
    // every replay re-checks the binding rather than only the --wait-submit ones.
    const promptBindingChanged =
      recordedPromptBindingHash !== null &&
      recordedPromptBindingHash !==
        this.readTerminalPromptBindingHash((params as { terminal: string }).terminal)
    const payloadHash = existingPromptReceipt
      ? existingPromptReceipt.payload_hash
      : isPromptMutation
        ? `${basePayloadHash}:${hashCanonical(
            this.runtime.getTerminalPromptRequestBinding((params as { terminal: string }).terminal)
          )}`
        : basePayloadHash
    const identity = { callerFingerprint, requestId, method: request.method, payloadHash }
    const atomicWorkerAcceptance =
      request.method === 'orchestration.workerStart' ||
      request.method === 'orchestration.federationAttachStart'
    // Worker starts perform asynchronous topology validation before their durable
    // acceptance claim. Join an identical in-process attempt before that boundary.
    if (atomicWorkerAcceptance) {
      const active = this.inFlight.get(key)
      if (active) {
        if (active.method !== request.method || active.payloadHash !== payloadHash) {
          throw new OrchestrationError(
            'request_mismatch',
            `Mutation request ${requestId} was already used with different input.`
          )
        }
        return attachMutationReceipt(await active.promise, requestId, true)
      }
    }
    const begun = existingPromptReceipt
      ? { disposition: existingPromptReceipt.state, row: existingPromptReceipt }
      : atomicWorkerAcceptance
        ? (() => {
            const row = db.getMutationReceipt(callerFingerprint, requestId)
            if (!row) {
              return { disposition: 'started' as const }
            }
            if (row.method !== request.method || row.payload_hash !== payloadHash) {
              throw new OrchestrationError(
                'request_mismatch',
                `Mutation request ${requestId} was already used with different input.`
              )
            }
            return { disposition: row.state, row }
          })()
        : db.beginMutationReceipt(identity)
    const resumedPendingWorkerDone =
      begun.disposition === 'pending' &&
      isResumablePendingWorkerDone(request.method, params, begun.row.receipt)
    const resumedPendingMutation =
      begun.disposition === 'pending' &&
      (request.method === 'orchestration.workerRelease' || resumedPendingWorkerDone)

    if (begun.disposition === 'completed') {
      const active = this.inFlight.get(key)
      if (active) {
        return attachMutationReceipt(await active.promise, requestId, true)
      }
      const receipt = JSON.parse(begun.row.receipt ?? 'null')
      const replayNudge = readMutationReplayNudge(receipt)
      const replayContext = {
        runtime: this.runtime,
        orchestrationCompatibilityEvidence: request.orchestrationCompatibilityEvidence
      }
      if (replayNudge?.kind === 'messages') {
        for (const target of replayNudge.targets) {
          assertStrictReplayRecipient(replayContext, target)
        }
      } else if (replayNudge?.kind === 'federation' && replayNudge.runId) {
        assertStrictCoordinator(replayContext, replayNudge.runId)
      }
      if (promptBindingChanged) {
        return attachMutationReceipt(
          markReplayedPromptIncarnationReplaced(receipt),
          requestId,
          true
        )
      }
      if (!descriptorReceipt && !shouldObserveCompletedMutation(request.method, params, receipt)) {
        return attachMutationReceipt(stripMutationReplayNudge(receipt), requestId, true)
      }
      let recordedReplayReceipt: unknown = receipt
      const replayObservation = Promise.resolve().then(() =>
        invoke({
          identity,
          recordReceipt: (result) => {
            recordedReplayReceipt = result
            if (!descriptorReceipt) {
              this.completeReceipt(db, identity, attachMutationReceipt(result, requestId, true))
            }
          },
          markWorkerDoneEffectFree: () => undefined,
          markEffectPossible: () => undefined,
          replayedReceipt: receipt
        })
      )
      this.inFlight.set(key, { method: request.method, payloadHash, promise: replayObservation })
      try {
        const observed = await replayObservation
        const replayed = attachMutationReceipt(observed, requestId, true)
        if (!descriptorReceipt) {
          this.completeReceipt(db, identity, preserveMutationReplayNudge(replayed, recordedReplayReceipt))
        }
        return replayed
      } catch (error) {
        // A descriptor replay that cannot be rebuilt fails explicitly (`board_replay_unavailable`,
        // `board_closed`) instead of answering with the descriptor's shape (§5.3).
        if (
          descriptorReceipt ||
          (error instanceof OrchestrationError &&
            ['strict_coordinator_required', 'strict_continuity_required'].includes(error.code))
        ) {
          throw error
        }
        // The original mutation is already durable; an observation-only replay
        // must not turn a completed request into a retry or resend opportunity.
        return attachMutationReceipt(stripMutationReplayNudge(receipt), requestId, true)
      } finally {
        this.inFlight.delete(key)
      }
    }
    if (begun.disposition === 'pending') {
      const active = this.inFlight.get(key)
      if (active) {
        return attachMutationReceipt(await active.promise, requestId, true)
      }
      assertPendingReceiptRefused(request.method, params, begun.row.receipt, requestId)
    }

    let recordedReceipt: unknown
    const recordReceipt = (result: unknown): void => {
      recordedReceipt = result
      // Why verbatim for a descriptor: the audit reference *is* the receipt, and the response it would
      // otherwise be wrapped into is exactly what §5.3 forbids storing.
      this.completeReceipt(
        db,
        identity,
        descriptorReceipt ? result : attachMutationReceipt(result, requestId, resumedPendingMutation)
      )
      // Keep completed receipts when post-commit notification fails; retries replay the durable effect.
      effectPossible = true
    }
    let effectPossible = false
    const active = Promise.resolve().then(() =>
      invoke({
        identity,
        recordReceipt,
        markWorkerDoneEffectFree: () => {
          db.checkpointPendingMutationReceipt({
            ...identity,
            receipt: EFFECT_FREE_WORKER_DONE_CHECKPOINT
          })
        },
        markEffectPossible: () => {
          effectPossible = true
        }
      })
    )
    this.inFlight.set(key, { method: request.method, payloadHash, promise: active })
    try {
      const result = await active
      const receipted = attachMutationReceipt(result, requestId, resumedPendingMutation)
      if (descriptorReceipt) {
        // Content returned without its access reference would make the response the receipt (§5.3).
        // Leaving the row `pending` makes a retry answer `operation_unknown` rather than re-read.
        if (recordedReceipt === undefined) {
          throw new OrchestrationError('operation_unknown', MISSING_DESCRIPTOR(requestId), {
            requestId
          })
        }
        return receipted
      }
      this.completeReceipt(db, identity, preserveMutationReplayNudge(receipted, recordedReceipt))
      return receipted
    } catch (error) {
      if (
        (!isPromptMutation || !effectPossible) &&
        !(error instanceof OrchestrationError && error.code === 'operation_unknown')
      ) {
        db.discardPendingMutationReceipt(callerFingerprint, requestId)
      }
      throw error
    } finally {
      this.inFlight.delete(key)
    }
  }

  private completeReceipt(
    db: ReturnType<OrcaRuntimeService['getOrchestrationDb']>,
    identity: { callerFingerprint: string; requestId: string; method: string; payloadHash: string },
    receipt: unknown
  ): void {
    db.completeMutationReceipt({ ...identity, receipt: JSON.stringify(receipt) })
  }

  // A replayed prompt may name a terminal that is gone; an unreadable binding is a changed one.
  private readTerminalPromptBindingHash(handle: string): string | null {
    try {
      return hashCanonical(this.runtime.getTerminalPromptRequestBinding(handle))
    } catch {
      return null
    }
  }

  getLocalAuthenticatedCallerFingerprint(): string {
    return this.runtime.getOrchestrationDb().getOrCreateLocalMutationCallerFingerprint()
  }
}

const MISSING_DESCRIPTOR = (requestId: string): string =>
  `Mutation ${requestId} completed without recording its Board access reference.`

const executorsByRuntime = new WeakMap<OrcaRuntimeService, OrchestrationMutationExecutor>()

export function getOrchestrationMutationExecutor(
  runtime: OrcaRuntimeService
): OrchestrationMutationExecutor {
  const existing = executorsByRuntime.get(runtime)
  if (existing) {
    return existing
  }
  const executor = new OrchestrationMutationExecutor(runtime)
  executorsByRuntime.set(runtime, executor)
  return executor
}
