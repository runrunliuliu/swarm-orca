import { z } from 'zod'
import { defineMethod, type RpcContext } from '../../../core'
import { RunRetireStrictParams } from '../../../../../../shared/rpc-contract/orchestration-runs-params'
import {
  strictCoordinatorRefusal,
  strictRunRetirement
} from '../../../../orchestration/strict-coordinator-policy'
import { assertStrictRetirementCaller } from '../../../strict-coordinator-retirement-authority'
import { assertStrictCoordinator } from '../../../strict-coordinator-authority'
import { hashCanonical } from '../../../orchestration-mutation-receipt'
import {
  strictRetirementInventory,
  assertStrictRetirementSettled,
  strictRetirementProcesses,
  strictRetirementResidualTerminals,
  type StrictRetirementProcessLiveness,
  type StrictRetirementResidualTerminal
} from '../../../../orchestration/strict-retirement-inventory'
import {
  assertStrictRetirementResidualsAccepted,
  strictRetirementResidualSummary
} from '../../../../orchestration/strict-retirement-residuals'

/**
 * What the fence answers when a reclaim command is offered after the Run retired.
 *
 * `assertStrictCoordinator` refuses as soon as `strictRunRetirement()` returns a stored receipt, and
 * a `workerRelease` request reaches it because `orchestration.workerRelease` is listed in
 * `ORCHESTRATION_MUTATION_METHODS` (`src/shared/orchestration-rpc-contract.ts`).
 */
const RETIREMENT_RELEASE_REFUSAL = {
  method: 'orchestration.workerRelease' as const,
  code: 'strict_coordinator_required' as const,
  source:
    'strict-coordinator-authority.ts:assertStrictCoordinator (refuses when strictRunRetirement() ' +
    'is set) + orchestration-rpc-contract.ts:ORCHESTRATION_MUTATION_METHODS'
}

/**
 * Reads are not orchestration mutations, so they are the only calls a retired Run still answers.
 * Answering with the release command here is what made the receipt unusable in the first place.
 */
function retiredResidualSteps(runId: string, dispatchId: string): string[] {
  return [
    `orca orchestration worker-show --dispatch ${dispatchId} --json`,
    `orca orchestration worker-list --run ${runId} --json`
  ]
}

export function retiredResidualOwnerAction(
  runId: string,
  residual: StrictRetirementResidualTerminal
): string {
  const surface = residual.terminalHandle
    ? `terminal ${residual.terminalHandle}`
    : `the surface owned by dispatch ${residual.dispatchId}`
  // `SETTLED` is the precondition that makes a close lawful here: it is a physical stop of a
  // surface that can no longer act, not a way to make anything look settled.
  const close = residual.terminalHandle
    ? `orca terminal close --terminal ${residual.terminalHandle}`
    : 'orca terminal close --terminal <handle>'
  const resolveHandle = residual.terminalHandle
    ? ''
    : ` Resolve the handle first with ` +
      `orca orchestration worker-show --dispatch ${residual.dispatchId} --json (a read, so it runs).`
  const state =
    residual.settlement === 'retained'
      ? `Dispatch ${residual.dispatchId} is settled and the release that ran kept this surface ` +
        `(releaseState: ${residual.releaseState}` +
        `${residual.retainedReason ? `, retainedReason: ${residual.retainedReason}` : ''}).`
      : `No release ever reached this surface before the Run retired ` +
        `(releaseState: ${residual.releaseState}).`
  return (
    `Run ${runId} is retired, so ${surface} can no longer be reclaimed through orchestration: ` +
    `${RETIREMENT_RELEASE_REFUSAL.method} now answers ${RETIREMENT_RELEASE_REFUSAL.code} ` +
    '("only the pinned, current Coordinator may perform this operation"), for the pinned ' +
    `Coordinator as much as for anyone else. ${state} The one physical stop left is an ` +
    'orchestration owner decision taken outside this Run, now that settling is already history: ' +
    `run \`${close}\` (or let the pane's process exit), then record that close in the Run's own ` +
    `notes.${resolveHandle} A close stops a process and settles nothing — it archives no output ` +
    `and leaves the row at ${residual.releaseState} — so it is never a release substitute and must ` +
    'never be run to make a Dispatch look released.'
  )
}

/**
 * A residual surface as the receipt states it: the record, the fence that rejects its reclaim, the
 * reads that still run, and the one physical stop an owner may still take.
 *
 * `ownerAction` is prose with the literal argv in it on purpose: the close is deliberately not a
 * `nextSteps` entry, whose invariant is "an orchestration command this Run still answers".
 */
function receiptResidual(runId: string, residual: StrictRetirementResidualTerminal) {
  return {
    ...residual,
    releaseRefusedAfterRetirement: {
      ...RETIREMENT_RELEASE_REFUSAL,
      command: `orca orchestration worker-release --dispatch ${residual.dispatchId} --json`,
      reason:
        `Run ${runId} is retired: the stored retirement makes the strict fence refuse ` +
        `orchestration.workerRelease on dispatch ${residual.dispatchId} with ` +
        `${RETIREMENT_RELEASE_REFUSAL.code}.`
    },
    nextSteps: retiredResidualSteps(runId, residual.dispatchId),
    ownerAction: retiredResidualOwnerAction(runId, residual)
  }
}

/** One `residualTerminals` entry as the receipt stores it. */
export type StrictRetirementResidualReceipt = ReturnType<typeof receiptResidual>

export const STRICT_RUN_RETIRE_METHODS = [
  defineMethod({
    name: 'orchestration.runRetireStrict',
    params: RunRetireStrictParams,
    handler: async (params, ctx) => {
      assertStrictRetirementCaller(ctx, params.run, params.from)
      const db = ctx.runtime.getOrchestrationDb()
      const prior = strictRunRetirement(db, params.run)
      if (prior !== undefined) {
        return prior
      }
      assertStrictCoordinator(ctx, params.run)
      const run = db.getRun(params.run)!
      if (run.consumer_generation !== params.generation) {
        strictCoordinatorRefusal(params.run, 'retirement generation changed')
      }
      // Pending receipts lack reliable Run scope; conservatively block instead of losing unknown effects.
      const assertNoPending = () => {
        const pending = z.object({ request_id: z.string() }).safeParse(
          db.db
            .prepare(`SELECT request_id FROM mutation_receipts WHERE state = 'pending'
        AND NOT (caller_fingerprint = ? AND request_id = ?) LIMIT 1`)
            .get(
              ctx.orchestrationMutation?.callerFingerprint ?? '',
              ctx.orchestrationMutation?.requestId ?? ''
            )
        )
        if (pending.success) {
          // Name the request: a bare "reconcile pending receipts" is a refusal without a next move.
          strictCoordinatorRefusal(
            params.run,
            `reconcile pending mutation receipt ${pending.data.request_id} first ` +
              `(orca orchestration request-show --request ${pending.data.request_id} --json) before retirement`
          )
        }
      }
      assertNoPending()
      const inventory = strictRetirementInventory(db, params.run)
      // Settlement + resource-release state is the decision. Liveness is recorded below because a
      // settled Dispatch can leave a background surface alive, and refusing on that fact (while
      // `worker-list --terminal-state reclaimable` reports nothing) is the deadlock in issue #69:
      // retirement performs no process action, so it cannot be gated on one it cannot take.
      assertStrictRetirementSettled(inventory, params.run)
      // Settlement decides; a leftover surface is a decision the caller has to state, never a reason
      // to wait for a process (that refusal was issue #69's deadlock).
      assertStrictRetirementResidualsAccepted(inventory, params.run, params.acceptResiduals)
      const { processes, unidentified } = strictRetirementProcesses(inventory)
      const processLiveness: StrictRetirementProcessLiveness[] = []
      for (const process of processes) {
        processLiveness.push({ ...process, verdict: await probeLiveness(ctx, process) })
      }
      const residualTerminals = strictRetirementResidualTerminals(inventory).map((residual) =>
        receiptResidual(params.run, residual)
      )
      // `unverifiable` blocks nothing any more, so the receipt has to say how to settle the
      // question instead: ask the execution host directly rather than reading absence as a refusal.
      const livenessNextSteps = processLiveness.some((entry) => entry.verdict === 'unverifiable')
        ? [`orca orchestration worker-list --run ${params.run} --include-remote --json`]
        : []
      assertStrictCoordinator(ctx, params.run)
      db.db.exec('BEGIN IMMEDIATE')
      try {
        assertNoPending()
        if (hashCanonical(inventory) !== hashCanonical(strictRetirementInventory(db, params.run))) {
          strictCoordinatorRefusal(params.run, 'inventory changed during retirement inspection')
        }
        const receipt = {
          runId: params.run,
          coordinatorPolicy: 'strict-v1',
          coordinatorState: 'retired',
          generation: params.generation + 1,
          decision: params.decision,
          retiredAt: new Date().toISOString(),
          exitedProcesses: processes.filter(
            (_, index) => processLiveness[index]?.verdict === 'exited'
          ),
          processLiveness,
          unidentifiedProcesses: unidentified,
          // A receipt that recommends a command the same retirement made unusable is the "gave a
          // road that does not run" failure this issue exists to remove. Every residual entry keeps
          // its reclaim command only as `releaseRefusedAfterRetirement`; the flat list holds reads
          // and the liveness follow-up, i.e. only calls a retired Run still answers. It is also a
          // de-duplicated summary: each entry's own `nextSteps` above is complete.
          residualTerminals,
          residualTerminalsSummary: strictRetirementResidualSummary(residualTerminals),
          // Why: "retired leaving a pane behind" is a decision, not an accident. It is stored with
          // the receipt so the reason survives the pane it describes. Absent when nothing was left:
          // `acceptedResidualTerminals: 0` read as "accepted something" on a Run that had no gap.
          residualAcceptance:
            params.acceptResiduals === undefined || residualTerminals.length === 0
              ? null
              : {
                  reason: params.acceptResiduals,
                  acceptedResidualTerminals: residualTerminals.length
                },
          // No budget cut here, unlike a refusal's blocker list: the set is already de-duplicated
          // reads, and slicing it dropped the one `worker-list --run` step that shows every row.
          nextSteps: [
            ...new Set([
              ...residualTerminals.flatMap((entry) => entry.nextSteps),
              ...livenessNextSteps
            ])
          ],
          externalJobsVerified: false
        }
        db.db
          .prepare(
            'INSERT INTO strict_run_retirements (run_id, generation, receipt) VALUES (?, ?, ?)'
          )
          .run(params.run, params.generation, JSON.stringify(receipt))
        db.routeAllUnreadDirectMessagesToRunMailbox(params.run, params.from)
        const updated = db.db
          .prepare(`UPDATE runs SET coordinator_handle = NULL, coordinator_pane_key = NULL,
        coordinator_orca_session_id = NULL, coordinator_orca_session_id_generation = NULL,
        consumer_generation = consumer_generation + 1, updated_at = datetime('now')
        WHERE id = ? AND consumer_generation = ?`)
          .run(params.run, params.generation)
        if (updated.changes !== 1) {
          strictCoordinatorRefusal(params.run, 'retirement generation changed')
        }
        db.fenceUnacknowledgedMailboxDeliveries(`run:${params.run}`)
        // Persist the outcome with the fence so a lost response cannot strand a pending request.
        ctx.recordMutationReceipt?.(receipt)
        db.db.exec('COMMIT')
        ctx.runtime.cancelMessageWaiters(`run:${params.run}`)
        return receipt
      } catch (error) {
        if (db.db.isTransaction) {
          db.db.exec('ROLLBACK')
        }
        throw error
      }
    }
  })
]

/**
 * A host that cannot answer is absence of evidence, not a live Worker: `unverifiable` is recorded
 * in the receipt so the Coordinator can inspect or release the surviving surface, and never turns
 * into a refusal it cannot clear. A thrown probe is the same absence.
 */
async function probeLiveness(
  ctx: RpcContext,
  process: { processIncarnation: string; hostScope: string }
): Promise<'live' | 'exited' | 'unverifiable'> {
  try {
    return await ctx.runtime.inspectTerminalProcessIncarnationLiveness(
      process.processIncarnation,
      process.hostScope
    )
  } catch {
    return 'unverifiable'
  }
}
