import { useEffect, useMemo, useState } from 'react'
import type {
  PoolRuntimeSnapshot,
  RankedCandidate,
  RoutingDecisionSnapshot,
  TaskTier
} from '../../../shared/agent-quota-routing-types'

export type AgentQuotaHint = {
  candidate: RankedCandidate
  pool: PoolRuntimeSnapshot | null
  isTopRecommended: boolean
  isCooldownOrFull: boolean
}

export type IndexedQuotaRecommendations = {
  decision: RoutingDecisionSnapshot
  topCandidate: RankedCandidate | null
  topPool: PoolRuntimeSnapshot | null
  byAgent: Map<string, AgentQuotaHint>
}

export function indexQuotaRecommendations(
  decision: RoutingDecisionSnapshot | null
): IndexedQuotaRecommendations | null {
  if (!decision || decision.rankedCandidates.length === 0) {
    return null
  }

  const topCandidate =
    decision.selectedCandidateId !== null
      ? (decision.rankedCandidates.find(
          (candidate) => candidate.candidateId === decision.selectedCandidateId && candidate.eligible
        ) ?? null)
      : null
  const topPool = topCandidate ? (decision.poolSnapshots[topCandidate.poolId] ?? null) : null

  const byAgent = new Map<string, AgentQuotaHint>()
  for (const candidate of decision.rankedCandidates) {
    if (byAgent.has(candidate.agent)) {
      continue
    }
    const pool = decision.poolSnapshots[candidate.poolId] ?? null
    const isCooldownOrFull =
      !candidate.eligible &&
      (candidate.skipReasons.includes('pool_cooldown') ||
        candidate.skipReasons.includes('pool_concurrency_full'))
    byAgent.set(candidate.agent, {
      candidate,
      pool,
      isTopRecommended: topCandidate?.candidateId === candidate.candidateId,
      isCooldownOrFull
    })
  }

  return {
    decision,
    topCandidate,
    topPool,
    byAgent
  }
}

export function formatPoolHintTooltip(
  candidate: RankedCandidate,
  pool: PoolRuntimeSnapshot | null,
  now = Date.now()
): string {
  const lines: string[] = [`${candidate.candidateId} (${candidate.poolId}): ${candidate.summary}`]
  if (pool) {
    lines.push(`Source: ${pool.source}${pool.isStale ? ' (stale)' : ''}`)
    if (pool.cooldownUntil !== null && pool.cooldownUntil > now) {
      const remainingSec = Math.max(1, Math.ceil((pool.cooldownUntil - now) / 1000))
      lines.push(
        `Cooldown: ${remainingSec}s remaining${pool.cooldownReason ? ` (${pool.cooldownReason})` : ''}`
      )
    }
  }
  return lines.join('\n')
}

export function useQuotaRoutingRecommendation(options: {
  enabled: boolean
  taskTier?: TaskTier
}): IndexedQuotaRecommendations | null {
  const { enabled, taskTier = 'standard' } = options
  const [decision, setDecision] = useState<RoutingDecisionSnapshot | null>(null)

  useEffect(() => {
    if (!enabled) {
      return
    }
    const recommend = window.api?.quotaRouting?.recommend
    if (!recommend) {
      return
    }
    let cancelled = false
    recommend({ taskTier, mode: 'advisory' })
      .then((snapshot) => {
        if (!cancelled) {
          setDecision(snapshot)
        }
      })
      .catch(() => {
        // Fail-open: never block manual agent selection when routing recommendation fails.
        if (!cancelled) {
          setDecision(null)
        }
      })
    return () => {
      cancelled = true
    }
  }, [enabled, taskTier])

  return useMemo(() => indexQuotaRecommendations(decision), [decision])
}
