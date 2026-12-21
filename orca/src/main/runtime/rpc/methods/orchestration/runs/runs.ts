import { defineMethod } from '../../../core'
import { OrchestrationError } from '../../../../orchestration/orchestration-error'
import { assertCallerHandleMatchesEvidence, resolveOrchestrationCaller } from './run-scope'
import { exposeRun, exposeRunWithBoard, runBoardReceiptOf, type RunReceipt } from './run-receipt'
import type { OrchestrationDb } from '../../../../orchestration/db'
import type { OrcaRuntimeService } from '../../../../orca-runtime'
import type { OrchestrationCallerIdentity } from '../../../../orchestration/orchestration-caller-identity'
import { currentDispatchAssigneeRun } from '../messaging/recipient-routing'
import {
  strictCoordinatorPolicy,
  strictRunRetirement
} from '../../../../orchestration/strict-coordinator-policy'
import {
  RunCreateParams,
  RunCurrentParams,
  RunListParams,
  RunShowParams,
  RunUnbindParams,
  RunUseParams
} from '../../../../../../shared/rpc-contract/orchestration-runs-params'

/**
 * Every single-Run receipt carries the Board half (issue #138 / D3).
 *
 * `runCreateGranted` already reported it, and leaving the other paths plain made the same Run describe
 * itself differently depending on which verb read it — a client could not tell "this host omits the
 * field" from "this Run is Board off". Reading it off the persisted configuration (never off the grant
 * or a default) keeps the one authority D2 froze. `runList` is the exception, and says why below.
 */
function boardReceipt(
  db: Pick<OrchestrationDb, 'db'>,
  run: Parameters<typeof exposeRun>[0]
): RunReceipt {
  return exposeRunWithBoard(run, runBoardReceiptOf(db, run.id))
}

function cancelBoundDispatchWaiters(
  runtime: OrcaRuntimeService,
  caller: OrchestrationCallerIdentity,
  runId: string
): void {
  const db = runtime.getOrchestrationDb()
  const dispatch = db.getActiveDispatchForIdentity(caller.address, caller.paneKey ?? undefined)
  if (dispatch && currentDispatchAssigneeRun(runtime, db, dispatch)?.id === runId) {
    runtime.cancelMessageWaiters(`dispatch:${dispatch.id}`)
  }
}

export const ORCHESTRATION_RUN_METHODS = [
  defineMethod({
    name: 'orchestration.runCreate',
    params: RunCreateParams,
    handler: (params, { orchestrationCompatibilityEvidence, orchestrationCaller, runtime }) => {
      const caller = resolveOrchestrationCaller(runtime, {
        callerTerminalHandle: params.from,
        callerEvidence: orchestrationCompatibilityEvidence,
        callerSession: orchestrationCaller,
        requireStablePane: true
      })
      const db = runtime.getOrchestrationDb()
      const priorRun = db.getCurrentRunForCoordinator(caller)
      const run = db.createRun({
        objective: params.objective,
        coordinatorHandle: caller.terminalHandle,
        coordinatorPaneKey: caller.paneKey,
        coordinatorOrcaSessionId: caller.orcaSessionId
      })
      runtime.cancelMessageWaiters(params.from)
      cancelBoundDispatchWaiters(runtime, caller, run.id)
      if (priorRun) {
        runtime.cancelMessageWaiters(`run:${priorRun.id}`)
      }
      return { run: boardReceipt(db, run) }
    }
  }),
  defineMethod({
    name: 'orchestration.runUse',
    params: RunUseParams,
    handler: (
      params,
      {
        runtime,
        legacyCoordinatorAuthority,
        orchestrationCompatibilityEvidence,
        orchestrationCompatibilityCallerAuthority: callerAuthority,
        orchestrationCaller
      }
    ) => {
      const caller = resolveOrchestrationCaller(runtime, {
        callerTerminalHandle: params.from,
        callerEvidence: orchestrationCompatibilityEvidence,
        callerAuthority,
        callerSession: orchestrationCaller,
        requireStablePane: true,
        evidenceAssertedByCaller: true
      })
      if (
        params.takeoverLegacy &&
        (callerAuthority?.terminalHandle !== params.from ||
          callerAuthority.paneKey !== caller.paneKey)
      ) {
        throw new OrchestrationError(
          'legacy_read_only',
          'Legacy takeover must be invoked by the live coordinator agent terminal it will bind. No effects were applied.',
          { effectsApplied: false }
        )
      }
      assertCallerHandleMatchesEvidence(runtime, params.from, orchestrationCompatibilityEvidence)
      const db = runtime.getOrchestrationDb()
      const priorRun = db.getCurrentRunForCoordinator(caller)
      const run = db.bindRun({
        runId: params.id,
        coordinatorHandle: caller.terminalHandle,
        coordinatorPaneKey: caller.paneKey,
        coordinatorOrcaSessionId: caller.orcaSessionId,
        takeoverLegacy: params.takeoverLegacy,
        legacyCoordinatorAuthority
      })
      if (!run) {
        throw new OrchestrationError(
          'run_not_found',
          `Run ${params.id} was not found or is inspect-only.`
        )
      }
      runtime.cancelMessageWaiters(params.from)
      cancelBoundDispatchWaiters(runtime, caller, run.id)
      runtime.cancelMessageWaiters(`run:${params.id}`)
      if (priorRun && priorRun.id !== params.id) {
        runtime.cancelMessageWaiters(`run:${priorRun.id}`)
      }
      return { run: exposeRun(run) }
    }
  }),
  defineMethod({
    name: 'orchestration.runCurrent',
    params: RunCurrentParams,
    handler: (params, { orchestrationCompatibilityEvidence, orchestrationCaller, runtime }) => {
      const caller = resolveOrchestrationCaller(runtime, {
        callerTerminalHandle: params.from,
        callerEvidence: orchestrationCompatibilityEvidence,
        callerSession: orchestrationCaller,
        requireStablePane: true
      })
      const run = runtime.getOrchestrationDb().getCurrentRunForCoordinator(caller)
      return {
        run: run ? boardReceipt(runtime.getOrchestrationDb(), run) : null,
        coordinatorPolicy:
          run && strictCoordinatorPolicy(runtime.getOrchestrationDb(), run.id) ? 'strict-v1' : null
      }
    }
  }),
  /**
   * Issue #389: the Mentored pair's lightweight Run is bound to the Worker as
   * its coordinator, so it keeps answering `runCurrent` after the Mentor is
   * released. This narrow verb unbinds exactly that Run — and only when the
   * caller is its current coordinator, the Run carries no Task/Dispatch work
   * and no strict policy pins it. Anything else is refused untouched, so a
   * stray call can never strip a live orchestration Run of its binding.
   */
  defineMethod({
    name: 'orchestration.runUnbind',
    params: RunUnbindParams,
    handler: (params, { orchestrationCompatibilityEvidence, orchestrationCaller, runtime }) => {
      const caller = resolveOrchestrationCaller(runtime, {
        callerTerminalHandle: params.from,
        callerEvidence: orchestrationCompatibilityEvidence,
        callerSession: orchestrationCaller,
        requireStablePane: true
      })
      const db = runtime.getOrchestrationDb()
      const run = db.getRun(params.run)
      if (!run || run.legacy === 1) {
        throw new OrchestrationError('run_not_found', `Run ${params.run} was not found.`)
      }
      const current = db.getCurrentRunForCoordinator(caller)
      if (current?.id !== run.id) {
        throw new OrchestrationError(
          'consumer_fenced',
          `Run ${params.run} is not the caller's current Run; refusing to unbind it.`,
          { effectsApplied: false }
        )
      }
      if (db.runHasOrchestrationWork(run.id)) {
        throw new OrchestrationError(
          'invalid_argument',
          `Run ${params.run} still has Task or Dispatch work; unbind is only for a lightweight Run.`,
          { effectsApplied: false }
        )
      }
      if (strictCoordinatorPolicy(db, run.id) || strictRunRetirement(db, run.id)) {
        throw new OrchestrationError(
          'strict_coordinator_required',
          `Run ${params.run} is strict-managed; its Coordinator binding cannot be released this way.`,
          { effectsApplied: false }
        )
      }
      const unbound = db.unbindRun(run.id)
      if (!unbound) {
        throw new OrchestrationError('run_not_found', `Run ${params.run} was not found.`)
      }
      runtime.cancelMessageWaiters(`run:${run.id}`)
      return { run: exposeRun(unbound) }
    }
  }),
  defineMethod({
    name: 'orchestration.runList',
    params: RunListParams,
    handler: (params, { runtime }) => {
      const listed = runtime.getOrchestrationDb().listRuns(params)
      // Why the list stays plain: it is a catalogue, not a receipt for one Run. Reading every Run's
      // persisted configuration would turn one damaged record into a failed page for every other Run,
      // and the design says Board availability comes from the versioned peer projection — not from
      // `boardEnabled` on a catalogue row.
      return { ...listed, runs: listed.runs.map(exposeRun) }
    }
  }),
  defineMethod({
    name: 'orchestration.runShow',
    params: RunShowParams,
    handler: (params, { runtime }) => {
      const run = runtime.getOrchestrationDb().getRun(params.id)
      if (!run) {
        throw new OrchestrationError('run_not_found', `Run ${params.id} was not found.`)
      }
      return {
        run: boardReceipt(runtime.getOrchestrationDb(), run),
        strictRetirement: strictRunRetirement(runtime.getOrchestrationDb(), run.id),
        coordinatorPolicy: strictCoordinatorPolicy(runtime.getOrchestrationDb(), run.id)
          ? 'strict-v1'
          : null
      }
    }
  })
]
