import type {
  PoolRuntimeSnapshot,
  RankedCandidate
} from '../../../../shared/agent-quota-routing-types'
import type { TuiAgent } from '../../../../shared/tui-agent'
import {
  formatPoolHintTooltip,
  type IndexedQuotaRecommendations
} from '@/hooks/useQuotaRoutingRecommendation'

export type AgentRowRecommendation = {
  candidate: RankedCandidate
  pool: PoolRuntimeSnapshot | null
  poolId: string
  summary: string
  tooltip: string
  /** Model id to pass on launch; `'default'` means "agent CLI default", shown as no model name. */
  launchModel: string
  /** Non-null only when the click applies the recommended model (consumer passed `onRecommendedSelect`). */
  appliedModel: string | null
}

export function recommendedLaunchModel(agent: TuiAgent, candidate: RankedCandidate): string {
  // Why: a codex profile name is a TOML alias, not a model id; launching `-m <alias>` would fail.
  if (candidate.modelId) {
    return candidate.modelId
  }
  return agent === 'codex' ? 'default' : candidate.profile
}

/** One source for every recommended-row surface: always `topCandidate`, never `byAgent` (which
 *  keeps only each agent's first-ranked candidate and can therefore name a different pool). */
export function resolveAgentRowRecommendation(
  agentId: TuiAgent,
  quotaRecommendations: IndexedQuotaRecommendations | null,
  options: { canApplyModel: boolean }
): AgentRowRecommendation | null {
  // Why: RankedCandidate.agent is a plain string; compare it, don't cast it to TuiAgent.
  const topCandidate = quotaRecommendations?.topCandidate ?? null
  if (!topCandidate || topCandidate.agent !== agentId) {
    return null
  }
  const launchModel = recommendedLaunchModel(agentId, topCandidate)
  const trimmedModel = launchModel.trim()
  return {
    candidate: topCandidate,
    pool: quotaRecommendations?.topPool ?? null,
    poolId: topCandidate.poolId,
    summary: topCandidate.summary,
    tooltip: formatPoolHintTooltip(topCandidate, quotaRecommendations?.topPool ?? null),
    launchModel,
    // Invariant: a row that names a model must apply it; a consumer that cannot apply one names none.
    appliedModel:
      options.canApplyModel && trimmedModel.length > 0 && trimmedModel !== 'default'
        ? trimmedModel
        : null
  }
}
