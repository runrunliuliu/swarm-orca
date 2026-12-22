import type { AgentQuotaRoutingConfig } from '../../shared/agent-quota-routing-types'
import { validateAgentQuotaRoutingConfig } from './routing-config'

/** Rediscovery owns model identities, not operator admission limits. */
export function preservePoolAdmission(
  existing: unknown,
  generated: AgentQuotaRoutingConfig
): AgentQuotaRoutingConfig {
  const parsed = validateAgentQuotaRoutingConfig(existing)
  if (!parsed.ok) {
    throw new Error(`Invalid existing routing config: ${parsed.errors.join('; ')}`)
  }
  const previous = new Map(parsed.config.pools.map((pool) => [pool.poolId, pool]))
  const pools = generated.pools.map((pool) => {
    const old = previous.get(pool.poolId)
    if (!old) {
      return pool
    }
    previous.delete(pool.poolId)
    if (old.admission && old.kind !== pool.kind) {
      throw new Error(`Cannot transfer admission across pool kinds: ${pool.poolId}`)
    }
    // An existing pool without admission must stay closed to auto launches.
    const { admission: _generatedAdmission, ...rest } = pool
    return {
      ...rest,
      ...(old.softBudget ? { softBudget: old.softBudget } : {}),
      ...(old.admission ? { admission: old.admission } : {})
    }
  })
  const removed = [...previous.values()].filter((pool) => pool.admission)
  if (removed.length) {
    throw new Error(
      `Regeneration would drop admission for: ${removed.map((pool) => pool.poolId).join(', ')}`
    )
  }
  const result = validateAgentQuotaRoutingConfig({ ...generated, pools })
  if (!result.ok) {
    throw new Error(result.errors.join('; '))
  }
  return result.config
}
