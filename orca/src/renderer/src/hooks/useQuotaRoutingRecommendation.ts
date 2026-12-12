import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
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
          (candidate) =>
            candidate.candidateId === decision.selectedCandidateId && candidate.eligible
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

/** How long any advisory decision stays informative when no rescue window bounds it. */
export const DECISION_STALE_MS = 60_000

/**
 * The instant an advisory decision stops being meaningful: the earliest P0 `validUntil`.
 * A decision with no P0 rescue is unbounded here; `DECISION_STALE_MS` ages it instead.
 */
export function decisionDeadline(decision: RoutingDecisionSnapshot | null): number {
  let deadline = Number.POSITIVE_INFINITY
  for (const candidate of decision?.rankedCandidates ?? []) {
    const priority = candidate.priority
    if (priority?.level === 'P0' && Number.isFinite(priority.validUntil)) {
      deadline = Math.min(deadline, priority.validUntil)
    }
  }
  return deadline
}

/**
 * One liveness rule for every surface that renders a decision. Returning null once the
 * deadline passes is what stops an expired rescue from being offered or selected; callers
 * must not re-derive it, or the surfaces drift apart again.
 */
export function useLiveDecision(options: {
  decision: RoutingDecisionSnapshot | null
  loading: boolean
  refresh: () => void
  /** A disabled consumer keeps no clock: it must not re-render on a tick it cannot use. */
  enabled?: boolean
}): {
  decision: RoutingDecisionSnapshot | null
  now: number
  refreshing: boolean
} {
  const { decision, loading, refresh, enabled = true } = options
  const [now, setNow] = useState(Date.now)
  const refreshRef = useRef(refresh)
  refreshRef.current = refresh
  const deadline = decisionDeadline(decision)

  useEffect(() => {
    if (!enabled) {
      return
    }
    // The clock keeps running even without a decision, so a failed fetch cannot freeze
    // cooldown countdowns or the age check that would retry it.
    const remaining = deadline - now
    const tick =
      remaining > 0 && remaining <= DECISION_STALE_MS
        ? Math.min(1000, remaining)
        : DECISION_STALE_MS
    const timer = window.setTimeout(
      () => {
        const time = Date.now()
        setNow(time)
        if (
          !loading &&
          (time >= deadline ||
            (decision !== null && time - decision.decidedAt >= DECISION_STALE_MS))
        ) {
          refreshRef.current()
        }
      },
      Math.max(0, now + tick - Date.now())
    )
    return () => window.clearTimeout(timer)
  }, [enabled, deadline, decision, loading, now])

  const live = decision !== null && now < deadline
  return {
    decision: live ? decision : null,
    now,
    // An expired decision is being replaced, not absent: the UI must say "ranking" and must
    // not claim no candidate is configured in the window before the refresh resolves.
    refreshing: loading || (decision !== null && !live)
  }
}

export function useQuotaRoutingRecommendation(options: {
  enabled: boolean
  taskTier?: TaskTier
}): IndexedQuotaRecommendations | null {
  const { enabled, taskTier = 'standard' } = options
  const [decision, setDecision] = useState<RoutingDecisionSnapshot | null>(null)
  const [loading, setLoading] = useState(false)
  const [refreshToken, setRefreshToken] = useState(0)
  // Why: a disabled mount has nothing to clear, and a no-op update still re-renders every
  // consumer (the whole tab strip for TabBar).
  const decisionRef = useRef(decision)
  decisionRef.current = decision
  const loadingRef = useRef(loading)
  loadingRef.current = loading

  useEffect(() => {
    if (!enabled) {
      // Drop the cached decision: reopening the picker after its rescue window closed must not
      // show (or let the user select) a recommendation that has already expired.
      if (decisionRef.current !== null) {
        setDecision(null)
      }
      if (loadingRef.current) {
        setLoading(false)
      }
      return
    }
    const recommend = window.api?.quotaRouting?.recommend
    if (!recommend) {
      return
    }
    let cancelled = false
    setLoading(true)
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
      .finally(() => {
        if (!cancelled) {
          setLoading(false)
        }
      })
    return () => {
      cancelled = true
    }
  }, [enabled, taskTier, refreshToken])

  const refresh = useCallback(() => setRefreshToken((token) => token + 1), [])
  const live = useLiveDecision({ decision: enabled ? decision : null, loading, refresh, enabled })
  return useMemo(() => indexQuotaRecommendations(live.decision), [live.decision])
}
