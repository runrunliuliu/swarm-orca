import type { RpcContext } from './core'
import type { OrcaRuntimeService } from '../orca-runtime'
import type { OrchestrationCompatibilityEvidence } from '../../../shared/orchestration-compatibility-evidence'
import {
  hasStrictCoordinatorRuns,
  strictCoordinatorPolicy,
  strictCoordinatorRefusal,
  strictRunRetirement,
  strictWorkerRunIds
} from '../orchestration/strict-coordinator-policy'
import { resolveOrchestrationParty } from '../orchestration/orchestration-party'
import { isEquivalentPaneKey } from '../orchestration/db/pane-key-match'
import { hashCanonical } from './orchestration-mutation-receipt'
import { assertNoAdministrativeHistoryFence } from '../orchestration/administrative-history-fence'
import type { DispatchContextRow } from '../orchestration/types'
import { OrchestrationError } from '../orchestration/orchestration-error'
import { CONTROLLER_REQUIRES_START_GRANT_CODE } from '../../../shared/controller-launch'

export function requireStrictTerminalCaller(
  runtime: OrcaRuntimeService,
  evidence: OrchestrationCompatibilityEvidence | undefined,
  declared?: string
) {
  const proof = runtime.verifyOrchestrationCompatibilityCaller(evidence, {
    currentRuntimeLaunchSufficient: true
  })
  if (!proof || (declared !== undefined && proof.terminalHandle !== declared)) {
    // Why before the generic refusal: a controller whose recovery tuple no longer matches is not
    // an ordinary unauthorized terminal, and "get your Coordinator" would send the operator to a
    // role that never existed for it. Only a matching implementation can say which it is.
    if (proof === null) {
      runtime.assertControllerIdentityRecoverable(evidence?.terminalHandle ?? '')
    }
    strictCoordinatorRefusal(
      'strict',
      'a live native terminal caller proof is required (a --from handle is not proof)'
    )
  }
  return proof
}

/**
 * A controller may only bind a strict Run through a start grant. `runCreateStrict` has no grant behind it,
 * so allowing it would let a non-LLM controller create a Run with no approved objective, deadline
 * or maxWorkers — exactly the discipline strict-v1 exists to enforce.
 */
export function assertControllerMayBindStrictRun(
  runtime: OrcaRuntimeService,
  terminalHandle: string
): void {
  if (runtime.getOrchestrationLaunchRole(terminalHandle) !== 'controller') {
    return
  }
  throw new OrchestrationError(
    CONTROLLER_REQUIRES_START_GRANT_CODE,
    'A controller terminal may create a strict Run only under a start grant: use run-create --grant <id> --strict-coordinator instead of run-create-strict.',
    { terminalHandle }
  )
}

export function assertStrictCoordinator(ctx: RpcContext, runId: string): void {
  const db = ctx.runtime.getOrchestrationDb()
  const policy = strictCoordinatorPolicy(db, runId)
  if (!policy) {
    return
  }
  const run = db.getRun(runId)
  const proof = requireStrictTerminalCaller(ctx.runtime, ctx.orchestrationCompatibilityEvidence)
  const expected = policy.authority
  if (
    !run ||
    strictRunRetirement(db, runId) !== undefined ||
    run.consumer_generation !== 1 ||
    run.coordinator_handle !== expected.terminalHandle ||
    proof.terminalHandle !== expected.terminalHandle ||
    proof.processIncarnation !== expected.processIncarnation ||
    proof.launchTokenHash !== expected.launchTokenHash ||
    !isEquivalentPaneKey(proof.paneKey, expected.paneKey) ||
    hashCanonical(proof.hostScope) !== hashCanonical(expected.hostScope)
  ) {
    strictCoordinatorRefusal(
      runId,
      'only the pinned, current Coordinator may perform this operation'
    )
  }
}

export function strictTargetRunIds(
  runtime: OrcaRuntimeService,
  address: string,
  includeRetired = false
): string[] {
  const db = runtime.getExistingOrchestrationDb?.()
  if (!db || !hasStrictCoordinatorRuns(db)) {
    return []
  }
  if (address.startsWith('dispatch:')) {
    const dispatch = db.getDispatchContextById(address.slice('dispatch:'.length))
    return dispatch && strictCoordinatorPolicy(db, dispatch.run_id) ? [dispatch.run_id] : []
  }
  if (address.startsWith('run:')) {
    return []
  }
  const party = resolveOrchestrationParty(address, db)
  return strictWorkerRunIds(
    db,
    {
      handle: party.terminalHandle,
      paneKey: party.terminalHandle ? runtime.getTerminalPaneKey(party.terminalHandle) : null,
      sessionId: party.orcaSessionId
    },
    includeRetired
  )
}

export function assertStrictRecipient(
  ctx: RpcContext,
  address: string,
  includeRetired = false
): void {
  const db = ctx.runtime.getExistingOrchestrationDb?.()
  if (db?.hasAdministrativeHistoryFences) {
    const pane = address.startsWith('term_') ? ctx.runtime.getTerminalPaneKey(address) : null
    assertNoAdministrativeHistoryFence(db, [address], pane ? [pane] : [])
  }
  for (const runId of strictTargetRunIds(ctx.runtime, address, includeRetired)) {
    assertStrictCoordinator(ctx, runId)
  }
}

export function assertStrictReplayRecipient(
  ctx: RpcContext,
  target: { to: string; runId?: string }
): void {
  assertStrictRecipient(ctx, target.to)
  if (target.runId) {
    assertStrictRecipient(ctx, target.runId)
  }
  // Old receipts without a scope cannot prove they belong to later work on a reused pane.
  for (const runId of strictTargetRunIds(ctx.runtime, target.to, true)) {
    if (target.runId === undefined || target.runId === runId) {
      assertStrictCoordinator(ctx, runId)
    }
  }
}

/** The persisted columns that record a Dispatch assignee's live identity. */
export type DispatchLiveIdentityColumns = Pick<
  DispatchContextRow,
  'assignee_pane_key' | 'launch_token_hash' | 'process_incarnation' | 'host_scope'
>

/** The live (PTY-derived) identity those columns are compared with. */
export type LiveWorkerIdentity = {
  paneKey: string | null | undefined
  launchTokenHash: string | null | undefined
  processIncarnation: string | null | undefined
  hostScope: unknown
}

/**
 * The single comparison of a Dispatch's recorded live identity against the identity the runtime
 * observes now.
 *
 * `assertStrictDispatchWorker` and the Board member predicate (`db/board/board-member.ts`) must agree
 * on this field set — M0 §5.1 forbids a second, private copy of it — so both call this function
 * instead of repeating the six comparisons.
 *
 * A persisted `host_scope` that is not JSON matches nothing: an unreadable identity is a non-match,
 * never a parse error escaping an admission check.
 */
export function dispatchLiveIdentityMatches(
  dispatch: DispatchLiveIdentityColumns,
  live: LiveWorkerIdentity
): boolean {
  if (!live.paneKey || !dispatch.assignee_pane_key || !live.launchTokenHash) {
    return false
  }
  if (live.launchTokenHash !== dispatch.launch_token_hash) {
    return false
  }
  if (live.processIncarnation !== dispatch.process_incarnation) {
    return false
  }
  if (!isEquivalentPaneKey(live.paneKey, dispatch.assignee_pane_key)) {
    return false
  }
  if (!dispatch.host_scope) {
    return false
  }
  try {
    return hashCanonical(live.hostScope) === hashCanonical(JSON.parse(dispatch.host_scope))
  } catch {
    return false
  }
}

export function assertStrictDispatchWorker(runtime: OrcaRuntimeService, dispatchId: string): void {
  const db = runtime.getExistingOrchestrationDb?.()
  const dispatch = db?.getDispatchContextById(dispatchId)
  if (!db || !dispatch || !strictCoordinatorPolicy(db, dispatch.run_id)) {
    return
  }
  const worker = dispatch.assignee_handle
    ? runtime.getOrchestrationDispatchAuthority(dispatch.assignee_handle)
    : null
  if (
    !worker?.paneKey ||
    !dispatchLiveIdentityMatches(dispatch, {
      paneKey: worker.paneKey,
      launchTokenHash: worker.launchTokenHash,
      processIncarnation: worker.processIncarnation,
      hostScope: worker.hostScope
    })
  ) {
    strictCoordinatorRefusal(dispatch.run_id, 'Worker launch identity changed before delivery')
  }
  const policy = strictCoordinatorPolicy(db, dispatch.run_id)!
  if (isEquivalentPaneKey(worker.paneKey, policy.authority.paneKey)) {
    strictCoordinatorRefusal(dispatch.run_id, 'the Coordinator pane cannot also be a Worker')
  }
}

export function assertNoStrictRawInput(runtime: OrcaRuntimeService, address: string): void {
  const db = runtime.getExistingOrchestrationDb?.()
  if (db?.hasAdministrativeHistoryFences) {
    const pane = address.startsWith('term_') ? runtime.getTerminalPaneKey(address) : null
    assertNoAdministrativeHistoryFence(db, [address], pane ? [pane] : [])
  }
  for (const runId of strictTargetRunIds(runtime, address)) {
    strictCoordinatorRefusal(
      runId,
      'raw Worker input is disabled; its Coordinator must use orchestration send/reply/dispatch'
    )
  }
}
