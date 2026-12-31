import {
  ComputeServiceError,
  type ComputeActionParams
} from '../../shared/compute-types'
import type { ComputeOwnershipStore } from './compute-ownership'

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/**
 * Cheap local admission check run before `up` spends a provider quota call:
 * rejects disallowed tiers and an already-full concurrency budget on a fresh
 * ownership snapshot. The locked re-check inside `reserveSessionSlot`
 * (`compute-guardrails.ts`) stays authoritative — this layer only fails fast
 * so a doomed request never reaches the provider. The budget cap is checked
 * separately by `checkBudgetGuardrail`, which needs a live quota reading.
 */
export function assertUpFrontGuardrails(
  store: ComputeOwnershipStore,
  params: ComputeActionParams
): void {
  const guardrails = store.getGuardrails()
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
    const active = store.listActive().length
    if (active >= guardrails.maxConcurrentSessions) {
      throw new ComputeServiceError({
        code: 'GUARDRAIL_VIOLATION',
        message: `${active} compute session(s) already active (global limit ${guardrails.maxConcurrentSessions})`
      })
    }
  }
}
