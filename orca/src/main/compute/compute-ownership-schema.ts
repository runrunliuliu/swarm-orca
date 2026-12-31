import type {
  ComputeGuardrails,
  ComputeSessionState
} from '../../shared/compute-types'
import type { ComputeOwnershipRecord } from './compute-ownership'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const SESSION_STATES: readonly ComputeSessionState[] = [
  'starting',
  'running',
  'stopping',
  'stopped',
  'zombie',
  'error'
]

function optionalString(value: unknown): boolean {
  return value === undefined || typeof value === 'string'
}

function optionalBoolean(value: unknown): boolean {
  return value === undefined || typeof value === 'boolean'
}

function validOwner(value: unknown): boolean {
  return (
    value === undefined ||
    (isRecord(value) &&
      Object.values(value).every((entry) => entry === undefined || typeof entry === 'string'))
  )
}

/**
 * Strict shape check: ownership.json is the billing guardrail's source of
 * truth, so a wrong-typed field (e.g. `released: "false"` parsing truthy)
 * must fail closed rather than be coerced into a wrong active/released call.
 */
export function parseOwnershipSessionRecord(value: unknown): ComputeOwnershipRecord | null {
  if (!isRecord(value)) {
    return null
  }
  const sessionId = value.sessionId
  const provider = value.provider
  const providerSessionId = value.providerSessionId
  const state = value.state
  const createdAt = value.createdAt
  if (
    typeof sessionId !== 'string' ||
    typeof provider !== 'string' ||
    typeof providerSessionId !== 'string' ||
    typeof createdAt !== 'string' ||
    typeof state !== 'string' ||
    !SESSION_STATES.includes(state as ComputeSessionState) ||
    !optionalString(value.tier) ||
    !optionalString(value.lastActivityAt) ||
    !optionalString(value.releasedAt) ||
    !optionalBoolean(value.keepAlive) ||
    !optionalBoolean(value.released) ||
    !validOwner(value.owner)
  ) {
    return null
  }
  return value as unknown as ComputeOwnershipRecord
}

function nonNegativeFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

export function parseOwnershipGuardrails(value: unknown): ComputeGuardrails | null {
  if (!isRecord(value)) {
    return null
  }
  const guardrails: ComputeGuardrails = {}
  if (value.allowedTiers !== undefined) {
    if (
      !Array.isArray(value.allowedTiers) ||
      value.allowedTiers.length === 0 ||
      !value.allowedTiers.every((tier) => typeof tier === 'string' && tier.length > 0)
    ) {
      return null
    }
    guardrails.allowedTiers = value.allowedTiers
  }
  if (value.maxConcurrentSessions !== undefined) {
    if (
      typeof value.maxConcurrentSessions !== 'number' ||
      !Number.isInteger(value.maxConcurrentSessions) ||
      value.maxConcurrentSessions < 0
    ) {
      return null
    }
    guardrails.maxConcurrentSessions = value.maxConcurrentSessions
  }
  if (value.autoStopIdleMinutes !== undefined) {
    if (!nonNegativeFinite(value.autoStopIdleMinutes)) {
      return null
    }
    guardrails.autoStopIdleMinutes = value.autoStopIdleMinutes
  }
  if (value.budgetLimit !== undefined) {
    if (
      !isRecord(value.budgetLimit) ||
      typeof value.budgetLimit.unit !== 'string' ||
      value.budgetLimit.unit.length === 0 ||
      !nonNegativeFinite(value.budgetLimit.maxAmount)
    ) {
      return null
    }
    guardrails.budgetLimit = {
      unit: value.budgetLimit.unit,
      maxAmount: value.budgetLimit.maxAmount
    }
  }
  return guardrails
}
