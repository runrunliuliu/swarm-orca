/**
 * Read-only model → routing attribution for usage stats (issue #290).
 *
 * Observed usage rows keep their raw model id; this module joins them to the
 * *current* quota-routing candidates through `resolveModelIdentity` and reports
 * the inference (`candidateId`/`poolId`/`identityMatch`) without touching the
 * persisted accounting. A config change therefore relabels display only —
 * history is never rewritten, and unresolved rows stay visibly unattributed.
 */
import type { AgentCandidateConfig } from '../../shared/agent-quota-routing-types'
import {
  resolveModelIdentity,
  type ModelIdentity,
  type ModelIdentityMatchKind
} from '../../shared/model-identity'

export type UsageModelAttribution = {
  candidateId: string | null
  poolId: string | null
  identityMatch: ModelIdentityMatchKind
}

export type AttributeUsageModelInput = {
  agent: string
  /** The model id exactly as the usage source recorded it; null = not recorded. */
  rawModel: string | null
  /** Provider/effort the source recorded; only pi populates these today. */
  provider?: string | null
  reasoningEffort?: string | null
  candidates: readonly AgentCandidateConfig[]
  /**
   * Optional verified variant→family lookup (Devin's `modelResolver` cache).
   * Consulted only when the raw id itself does not resolve exactly — an exact
   * recorded id always wins over a derived family slug.
   */
  resolveFamily?: (model: string) => string | null
}

export function attributeUsageModel(input: AttributeUsageModelInput): UsageModelAttribution {
  const candidates = input.candidates.filter(
    (candidate) => candidate.agent === input.agent && candidate.enabled
  )
  const direct = resolveModelIdentity({
    agent: input.agent,
    rawModel: input.rawModel,
    provider: input.provider ?? null,
    reasoningEffort: input.reasoningEffort ?? null,
    candidates
  })
  // The family fallback exists only for a complete miss: an ambiguous direct
  // match already has candidate evidence and must not be overridden.
  if (direct.match !== 'none' || input.rawModel === null) {
    return pick(direct)
  }
  const family = input.resolveFamily?.(input.rawModel) ?? null
  if (family === null || family === input.rawModel) {
    return pick(direct)
  }
  const viaFamily = resolveModelIdentity({
    agent: input.agent,
    rawModel: family,
    provider: input.provider ?? null,
    reasoningEffort: input.reasoningEffort ?? null,
    candidates
  })
  // The family slug is derived evidence, not a recorded id: report it as an
  // alias-grade match so consumers can tell it apart from an exact hit.
  return viaFamily.match === 'exact' ? { ...pick(viaFamily), identityMatch: 'alias' } : pick(direct)
}

function pick(identity: ModelIdentity): UsageModelAttribution {
  return {
    candidateId: identity.candidateId,
    poolId: identity.poolId,
    identityMatch: identity.match
  }
}
