import { z } from 'zod'
import type { RpcContext } from './core'
import { OrchestrationError } from '../orchestration/orchestration-error'
import {
  strictCoordinatorPolicy,
  strictRunRetirement,
  strictWorkerRunIds,
  strictTerminalAuthoritySchema
} from '../orchestration/strict-coordinator-policy'
import { isEquivalentPaneKey } from '../orchestration/db/pane-key-match'
import type { OrchestrationDb } from '../orchestration/db'
import { hashCanonical } from './orchestration-mutation-receipt'
import { generateId } from '../orchestration/db/generated-id'
import { OPERATOR_RECOVERY_ERROR_CODES as CODES } from '../../../shared/orchestration-operator-recovery-codes'

/**
 * The audited operator deadline fallback (issue #148): stop/release one Dispatch of one
 * granted/strict Run whose pinned Coordinator can no longer prove itself. It is the only RPC
 * surface that may act without the pinned owner's live proof, so the scope is checked before any
 * effect and cannot be spent on retirement, Board owner actions, or new work.
 */
export const OPERATOR_RECOVERY_METHODS = new Set([
  'orchestration.operatorStop',
  'orchestration.operatorRelease'
])

const OPERATOR_SCOPE_FIELD = 'operatorScope'

export type OperatorRecoveryAction = 'stop' | 'release'

export type StrictOperatorRecoveryAuthorization = {
  actionId: string
  runId: string
  dispatchId: string
  action: OperatorRecoveryAction
  actor: string
  reason: string
  callerClass: 'mobile' | 'runtime' | 'undeclared'
  coordinatorAuthority: 'lost'
  mutationRequestId: string | null
}

export function isOperatorRecoveryMethod(method: string): boolean {
  return OPERATOR_RECOVERY_METHODS.has(method)
}

/** Raw params, because the check runs before schema parsing and must not be defeated by stripping. */
export function carriesOperatorScope(params: unknown): boolean {
  return (
    typeof params === 'object' && params !== null && Object.hasOwn(params, OPERATOR_SCOPE_FIELD)
  )
}

/**
 * The scope is a capability the caller spends on exactly two methods. Naming it anywhere else —
 * retirement, Board owner actions, dispatch/worker start — is refused here rather than by an
 * unknown-key schema error, so the receipt says which boundary was crossed.
 */
export function assertOperatorScopeMethod(method: string, params: unknown): void {
  if (!carriesOperatorScope(params) || isOperatorRecoveryMethod(method)) {
    return
  }
  throw new OrchestrationError(
    CODES.scopeViolation,
    `The operator recovery scope covers only orchestration.operatorStop and ` +
      `orchestration.operatorRelease; ${method} is refused. Retire, close, revoke or start work ` +
      `only as the pinned Coordinator.`,
    { method, allowedMethods: [...OPERATOR_RECOVERY_METHODS] }
  )
}

const ScopedRequest = z.object({
  run: z.string().min(1),
  dispatch: z.string().min(1),
  operatorScope: z.object({ actor: z.string(), reason: z.string() })
})

function operatorRefusal(code: string, message: string, data: Record<string, unknown> = {}): never {
  throw new OrchestrationError(code, message, data)
}

function trimmedScope(params: unknown): { actor: string; reason: string } {
  const parsed = ScopedRequest.safeParse(params)
  if (!parsed.success) {
    operatorRefusal(CODES.scopeInvalid, 'A Run, a Dispatch and an operator scope are required.')
  }
  const actor = parsed.data.operatorScope.actor.trim()
  const reason = parsed.data.operatorScope.reason.trim()
  if (!actor || !reason) {
    operatorRefusal(
      CODES.auditRequired,
      'The operator recovery path records who asked and why; --actor and --reason must not be blank.',
      { runId: parsed.data.run, dispatchId: parsed.data.dispatch }
    )
  }
  return { actor, reason }
}

function callerAddresses(ctx: RpcContext, params: unknown): string[] {
  const evidence = ctx.orchestrationCompatibilityEvidence
  const caller = ctx.orchestrationCaller
  // Raw params are checked before parsing, so the legacy caller field is read structurally.
  const declared =
    typeof params === 'object' && params !== null && 'from' in params ? params.from : undefined
  return [
    evidence?.terminalHandle,
    caller?.terminalHandle,
    caller?.address,
    caller?.orcaSessionId ? `session:${caller.orcaSessionId}` : undefined,
    typeof declared === 'string' ? declared : undefined
  ].filter((value): value is string => typeof value === 'string' && value.length > 0)
}

/** Runs whose pinned Coordinator this caller claims to be. */
function coordinatorRunsOf(db: OrchestrationDb, address: string, paneKey: string | null): string[] {
  const rows = z
    .array(z.object({ run_id: z.string(), authority: z.string() }))
    .parse(db.db.prepare('SELECT run_id, authority FROM strict_run_coordinators').all())
  return rows
    .filter((row) => {
      const authority = strictTerminalAuthoritySchema.parse(JSON.parse(row.authority))
      return (
        authority.terminalHandle === address ||
        (paneKey !== null && isEquivalentPaneKey(paneKey, authority.paneKey))
      )
    })
    .map((row) => row.run_id)
}

/**
 * The pinned owner can still act when its exact process is the one currently holding the terminal.
 * A launch-token hash is deliberately not required: a runtime restart can drop it, but the process
 * that is still running is the owner, and the deadline fallback exists for an absent one.
 */
function ownerAuthorityIsLive(
  ctx: RpcContext,
  pinned: z.infer<typeof strictTerminalAuthoritySchema>
): boolean {
  const live = ctx.runtime.getOrchestrationDispatchAuthority(pinned.terminalHandle)
  return Boolean(
    live?.paneKey &&
    live.processIncarnation === pinned.processIncarnation &&
    isEquivalentPaneKey(live.paneKey, pinned.paneKey) &&
    hashCanonical(live.hostScope) === hashCanonical(pinned.hostScope)
  )
}

export function authorizeStrictOperatorRecovery(
  ctx: RpcContext,
  params: unknown,
  action: OperatorRecoveryAction
): StrictOperatorRecoveryAuthorization {
  const { actor, reason } = trimmedScope(params)
  const scoped = ScopedRequest.parse(params)
  const db = ctx.runtime.getExistingOrchestrationDb?.() ?? ctx.runtime.getOrchestrationDb()
  const dispatch = db.getDispatchContextById(scoped.dispatch)
  if (!dispatch) {
    operatorRefusal(CODES.dispatchNotFound, `Dispatch ${scoped.dispatch} was not found.`, {
      runId: scoped.run,
      dispatchId: scoped.dispatch
    })
  }
  if (dispatch.run_id !== scoped.run) {
    operatorRefusal(
      CODES.runMismatch,
      `Dispatch ${scoped.dispatch} belongs to Run ${dispatch.run_id}, not ${scoped.run}. ` +
        'This path acts on one named Run only.',
      { runId: scoped.run, dispatchId: scoped.dispatch, dispatchRunId: dispatch.run_id }
    )
  }
  const policy = strictCoordinatorPolicy(db, scoped.run)
  if (!policy) {
    operatorRefusal(
      CODES.notApplicable,
      `Run ${scoped.run} is not a granted/strict Run; use the ordinary worker-${action} path.`,
      { runId: scoped.run, dispatchId: scoped.dispatch }
    )
  }
  if (strictRunRetirement(db, scoped.run) !== undefined) {
    operatorRefusal(
      CODES.runRetired,
      `Run ${scoped.run} is retired; its Dispatches were settled before retirement and no ` +
        `${action} is accepted afterwards.`,
      { runId: scoped.run, dispatchId: scoped.dispatch }
    )
  }
  if (db.getFederatedDispatch(scoped.dispatch)) {
    operatorRefusal(
      CODES.federatedUnsupported,
      'The operator recovery path stops local Dispatches only; cross-runtime takeover is not ' +
        'supported. Ask that execution host to stop its own Worker.',
      { runId: scoped.run, dispatchId: scoped.dispatch }
    )
  }
  if (ownerAuthorityIsLive(ctx, policy.authority)) {
    operatorRefusal(
      CODES.ownerLive,
      `The pinned Coordinator of Run ${scoped.run} is still the live owner; use ` +
        `orca orchestration worker-${action} --dispatch ${scoped.dispatch} as that owner. The ` +
        'operator path exists for a lost owner, not to replace a live one.',
      { runId: scoped.run, dispatchId: scoped.dispatch }
    )
  }
  for (const address of callerAddresses(ctx, params)) {
    if (coordinatorRunsOf(db, address, null).length > 0) {
      operatorRefusal(
        CODES.scopeViolation,
        'This caller claims a pinned Coordinator role, which this path never serves: a live owner ' +
          `uses worker-${action}, and a lost one is not the process asking here.`,
        { runId: scoped.run, dispatchId: scoped.dispatch }
      )
    }
    if (strictWorkerRunIds(db, { handle: address }, true).length > 0) {
      operatorRefusal(
        CODES.scopeViolation,
        'A Run member cannot take the operator role; report to its Coordinator instead.',
        { runId: scoped.run, dispatchId: scoped.dispatch }
      )
    }
  }
  return {
    actionId: generateId('opact'),
    runId: scoped.run,
    dispatchId: scoped.dispatch,
    action,
    actor,
    reason,
    callerClass:
      ctx.clientKind === 'mobile'
        ? 'mobile'
        : ctx.clientKind === 'runtime'
          ? 'runtime'
          : 'undeclared',
    coordinatorAuthority: 'lost',
    mutationRequestId: ctx.orchestrationMutation?.requestId ?? null
  }
}
