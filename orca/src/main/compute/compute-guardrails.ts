import { randomUUID } from 'node:crypto'
import {
  ComputeServiceError,
  type ComputeActionParams,
  type ComputeProviderId,
  type ComputeQuota,
  type ComputeSession
} from '../../shared/compute-types'
import {
  computeOwnershipRecord,
  type ComputeOwnershipFile,
  type ComputeOwnershipStore,
  type ComputeSessionOwner
} from './compute-ownership'
import { mergeListedSession } from './compute-session-params'

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/**
 * Synchronous admission checks against a fresh ownership snapshot. Runs
 * inside the store's cross-process lock together with the reservation
 * write, so two `compute mcp` processes cannot both pass the last slot.
 */
export function assertAdmissionGuardrails(
  data: ComputeOwnershipFile,
  params: ComputeActionParams
): void {
  const guardrails = data.guardrails
  if (!guardrails) {
    return
  }
  const tier = asString(params.tier)
  if (guardrails.allowedTiers) {
    if (!tier) {
      throw new ComputeServiceError({
        code: 'GUARDRAIL_VIOLATION',
        message: `tier is required when allowedTiers is set (${guardrails.allowedTiers.join(', ')})`
      })
    }
    if (!guardrails.allowedTiers.includes(tier)) {
      throw new ComputeServiceError({
        code: 'GUARDRAIL_VIOLATION',
        message: `tier '${tier}' is not in allowedTiers (${guardrails.allowedTiers.join(', ')})`
      })
    }
  }
  if (typeof guardrails.maxConcurrentSessions === 'number') {
    const active = Object.values(data.sessions).filter((record) => !record.released).length
    if (active >= guardrails.maxConcurrentSessions) {
      throw new ComputeServiceError({
        code: 'GUARDRAIL_VIOLATION',
        message: `${active} compute session(s) already active (global limit ${guardrails.maxConcurrentSessions})`
      })
    }
  }
}

/**
 * `budgetLimit.maxAmount` is a cumulative spend ceiling in `unit`, validated
 * against the provider-reported `used`. Phase 1 cannot meter per-session
 * spend, so a provider that cannot report `used`/`remaining` in that unit
 * fails closed instead of letting the cap go unchecked.
 */
export async function checkBudgetGuardrail(
  store: ComputeOwnershipStore,
  providerId: string,
  quota: () => Promise<ComputeQuota>
): Promise<void> {
  const budget = store.getGuardrails()?.budgetLimit
  if (!budget) {
    return
  }
  const report = await quota()
  if (report.unit !== budget.unit) {
    throw new ComputeServiceError({
      code: 'GUARDRAIL_VIOLATION',
      message: `budget limit unit '${budget.unit}' does not match provider quota unit '${report.unit}'`
    })
  }
  if (typeof report.used !== 'number' || typeof report.remaining !== 'number') {
    throw new ComputeServiceError({
      code: 'GUARDRAIL_VIOLATION',
      message: `cannot validate budget cap ${budget.maxAmount} ${budget.unit}: provider '${providerId}' does not report numeric used/remaining`
    })
  }
  if (report.used >= budget.maxAmount) {
    throw new ComputeServiceError({
      code: 'GUARDRAIL_VIOLATION',
      message: `budget cap reached: used ${report.used} ${budget.unit} >= limit ${budget.maxAmount} ${budget.unit}`
    })
  }
  if (report.remaining <= 0) {
    throw new ComputeServiceError({
      code: 'GUARDRAIL_VIOLATION',
      message: `no remaining ${budget.unit} budget (remaining ${report.remaining})`
    })
  }
}

/**
 * Admission + reservation in one locked transaction: the pending record counts
 * against concurrency limits before the (slow) provider `up` runs, and is
 * replaced by the real session id or removed on failure.
 */
export function reserveSessionSlot(
  store: ComputeOwnershipStore,
  providerId: string,
  params: ComputeActionParams,
  owner: ComputeSessionOwner | undefined,
  now: string
): string {
  return store.transact((data) => {
    assertAdmissionGuardrails(data, params)
    const pending = `${providerId}:pending-${randomUUID()}`
    data.sessions[pending] = {
      sessionId: pending,
      provider: providerId,
      providerSessionId: pending.slice(providerId.length + 1),
      tier: asString(params.tier),
      state: 'starting',
      owner,
      createdAt: now,
      released: false
    }
    return { value: pending, changed: true }
  })
}

export function releaseSessionSlot(store: ComputeOwnershipStore, reservationId: string): void {
  store.transact((current) => {
    delete current.sessions[reservationId]
    return { value: undefined, changed: true }
  })
}

export function commitSessionSlot(
  store: ComputeOwnershipStore,
  reservationId: string,
  session: ComputeSession,
  owner: ComputeSessionOwner | undefined
): void {
  store.transact((current) => {
    delete current.sessions[reservationId]
    current.sessions[session.id] = computeOwnershipRecord(session, owner)
    return { value: undefined, changed: true }
  })
}

/**
 * Error codes that prove `up` was rejected before any remote allocation:
 * auth, disabled upstream API, guardrail/admission refusal, unsupported
 * action, and providers that never launched. Anything else — TIMEOUT,
 * UPSTREAM_ERROR, INVALID_RESPONSE, OUTPUT_TRUNCATED, INTERNAL, or a
 * non-service throw — leaves allocation uncertain.
 */
const DEFINITE_NO_ALLOCATION_CODES: ReadonlySet<string> = new Set([
  'AUTH_REQUIRED',
  'SERVICE_DISABLED',
  'GUARDRAIL_VIOLATION',
  'ACTION_NOT_SUPPORTED',
  'PROVIDER_NOT_FOUND',
  'PROVIDER_INVALID',
  'PROVIDER_UNAVAILABLE'
])

export type RemoteSessionIndex = Map<string, Record<string, unknown>>

/** Index a provider `list` payload by provider session id; null when unusable. */
export function remoteSessionIndex(listData: unknown): RemoteSessionIndex | null {
  if (!Array.isArray(listData)) {
    return null
  }
  const index: RemoteSessionIndex = new Map()
  for (const item of listData) {
    if (!isRecord(item)) {
      continue
    }
    const id = asString(item.providerSessionId) ?? asString(item.name)
    if (id) {
      index.set(id, item)
    }
  }
  return index
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function sameSessionSet(a: RemoteSessionIndex, b: RemoteSessionIndex): boolean {
  if (a.size !== b.size) {
    return false
  }
  for (const key of a.keys()) {
    if (!b.has(key)) {
      return false
    }
  }
  return true
}

export type SettleFailedUpOptions = {
  error: unknown
  store: ComputeOwnershipStore
  reservationId: string
  providerId: ComputeProviderId
  /** Remote session index captured before `up`; null when that listing failed. */
  baseline: RemoteSessionIndex | null
  /** Fresh provider `list` data; may throw on provider failure. */
  listRemote: () => Promise<unknown>
  owner: ComputeSessionOwner | undefined
  now: () => string
}

/**
 * Decide the pending slot's fate after a failed `up`. The slot is freed only
 * when the failure proves nothing was allocated — a definite error code, or a
 * before/after remote listing that is identical. An uncertain outcome keeps
 * the slot counting against concurrency limits (a leaked pending record is
 * recoverable; a second billable session is not), unless the listing shows
 * exactly one new session, which is adopted as the real ownership record.
 */
export async function settleFailedUpReservation(options: SettleFailedUpOptions): Promise<void> {
  const { error, store, reservationId, providerId, baseline, listRemote, owner, now } = options
  const code = error instanceof ComputeServiceError ? error.detail.code : undefined
  if (code !== undefined && DEFINITE_NO_ALLOCATION_CODES.has(code)) {
    releaseSessionSlot(store, reservationId)
    return
  }
  if (!baseline) {
    return
  }
  let after: RemoteSessionIndex | null
  try {
    after = remoteSessionIndex(await listRemote())
  } catch {
    return
  }
  if (!after) {
    return
  }
  if (sameSessionSet(baseline, after)) {
    releaseSessionSlot(store, reservationId)
    return
  }
  const added = [...after.keys()].filter((key) => !baseline.has(key))
  const item = added.length === 1 ? after.get(added[0]) : undefined
  if (item) {
    commitSessionSlot(
      store,
      reservationId,
      mergeListedSession(providerId, item, undefined, now()),
      owner
    )
  }
}
