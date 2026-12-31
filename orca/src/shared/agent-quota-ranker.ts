import { isOffPeakDiscountActive, scorePool } from './agent-quota-pool-score'
import { buildEligibleSummary, buildSkippedSummary } from './agent-quota-rank-summary'
import type {
  AgentCandidateConfig,
  CandidateSkipReason,
  PoolObservationSource,
  PoolRuntimeSnapshot,
  QuotaActivityScheduleConfig,
  QuotaPoolConfig,
  RankedCandidate,
  RoutingDecisionSnapshot,
  RoutingMode,
  TaskTier
} from './agent-quota-routing-types'

export { isOffPeakDiscountActive }

export type RankCandidatesInput = {
  pools: readonly QuotaPoolConfig[]
  candidates: readonly AgentCandidateConfig[]
  poolSnapshots: Readonly<Record<string, PoolRuntimeSnapshot>>
  taskTier?: TaskTier
  requiredCapabilities?: readonly string[]
  mode?: RoutingMode
  allowUnknownInAuto?: boolean
  /** Advisory-only activity weighting (issue #350); ignored when mode is 'auto'. */
  activitySchedule?: QuotaActivityScheduleConfig
  /** AE-02 launch-path gate results keyed by candidateId, computed by the
   *  service for `mode: 'auto'` requests only. Advisory ranking never sees
   *  them, so ordinary recommendations are unaffected. */
  launchGateSkipReasons?: ReadonlyMap<string, CandidateSkipReason>
  now?: number
  decisionId?: string
}

const OBSERVATION_RELIABILITY: Record<PoolObservationSource, number> = {
  live_quota: 4,
  local_budget: 3,
  cooldown_only: 2,
  unknown: 1
}

function createUnknownSnapshot(poolId: string, now: number): PoolRuntimeSnapshot {
  return {
    poolId,
    observedAt: now,
    source: 'unknown',
    isStale: false,
    primaryWindow: null,
    secondaryWindow: null,
    localBudgetUsedPercent: null,
    activeInFlight: 0,
    cooldownUntil: null,
    cooldownReason: null,
    recentErrorCount: 0
  }
}

function compareStrings(a: string, b: string): number {
  return a === b ? 0 : a < b ? -1 : 1
}

export function rankCandidates(input: RankCandidatesInput): RoutingDecisionSnapshot {
  const now = input.now ?? Date.now()
  const taskTier: TaskTier = input.taskTier ?? 'standard'
  const requiredCapabilities = [...(input.requiredCapabilities ?? [])]
  const mode: RoutingMode = input.mode ?? 'advisory'
  const allowUnknownInAuto = input.allowUnknownInAuto ?? false

  const poolMap = new Map<string, QuotaPoolConfig>()
  for (const pool of input.pools) {
    poolMap.set(pool.poolId, pool)
  }

  const normalizedSnapshots: Record<string, PoolRuntimeSnapshot> = {}
  for (const pool of input.pools) {
    normalizedSnapshots[pool.poolId] =
      input.poolSnapshots[pool.poolId] ?? createUnknownSnapshot(pool.poolId, now)
  }

  const devinPools = new Set(
    input.candidates.filter((c) => c.agent === 'devin').map((c) => c.poolId)
  )
  const affinityByCandidateId = new Map(
    input.candidates.map((candidate) => [
      candidate.candidateId,
      candidate.taskAffinity[taskTier] ?? 50
    ])
  )
  const poolDecisions = new Map<string, ReturnType<typeof scorePool>>()
  const ranked: RankedCandidate[] = input.candidates.map((candidate) => {
    const pool = poolMap.get(candidate.poolId)
    const snapshot = pool ? normalizedSnapshots[pool.poolId] : undefined
    const skipReasons: CandidateSkipReason[] = []

    if (!candidate.enabled) {
      skipReasons.push('disabled')
    }
    if (!pool) {
      skipReasons.push('pool_missing')
    }
    if (!candidate.allowedTaskTiers.includes(taskTier)) {
      skipReasons.push('task_tier_unsupported')
    }
    if (requiredCapabilities.length > 0) {
      const caps = new Set(candidate.capabilities ?? [])
      const missingCap = requiredCapabilities.some((cap) => !caps.has(cap))
      if (missingCap) {
        skipReasons.push('capability_mismatch')
      }
    }
    if (pool && snapshot) {
      // Issue #766: pools opted into off-peak-only are ineligible outside their
      // discount windows in every mode — no peak-price fallback.
      if (
        pool.offPeakDiscount?.onlyDuringOffPeak === true &&
        !isOffPeakDiscountActive(pool.offPeakDiscount, now)
      ) {
        skipReasons.push('outside_off_peak_window')
      }
      if (snapshot.cooldownUntil !== null && snapshot.cooldownUntil > now) {
        skipReasons.push('pool_cooldown')
      }
      if (snapshot.activeInFlight >= pool.maxConcurrency) {
        skipReasons.push('pool_concurrency_full')
      }
      const primaryExhausted =
        snapshot.primaryWindow !== null &&
        (snapshot.primaryWindow.resetsAt === null || snapshot.primaryWindow.resetsAt > now) &&
        snapshot.primaryWindow.usedPercent >= 98
      const secondaryExhausted =
        snapshot.secondaryWindow !== null &&
        (snapshot.secondaryWindow.resetsAt === null || snapshot.secondaryWindow.resetsAt > now) &&
        snapshot.secondaryWindow.usedPercent >= 99
      if (
        snapshot.source === 'live_quota' &&
        !snapshot.isStale &&
        (primaryExhausted || secondaryExhausted)
      ) {
        skipReasons.push('pool_exhausted')
      }
      if (mode === 'auto' && !allowUnknownInAuto && snapshot.source === 'unknown') {
        skipReasons.push('unknown_disallowed_in_auto')
      }
      // Generic auto scoring predates refill. Only the host supplies launch gates.
      if (
        mode === 'auto' &&
        input.launchGateSkipReasons &&
        (!pool.admission || snapshot.admission?.status !== 'admitted')
      ) {
        skipReasons.push('pool_admission_held')
      }
    }
    // AE-02: the verified-default-path gate applies to auto requests only.
    if (mode === 'auto') {
      const gateReason = input.launchGateSkipReasons?.get(candidate.candidateId)
      if (gateReason) {
        skipReasons.push(gateReason)
      }
    }

    if (skipReasons.length > 0 || !pool || !snapshot) {
      return {
        candidateId: candidate.candidateId,
        agent: candidate.agent,
        profile: candidate.profile,
        ...(candidate.modelId ? { modelId: candidate.modelId } : {}),
        poolId: candidate.poolId,
        eligible: false,
        skipReasons,
        breakdown: null,
        summary: buildSkippedSummary(skipReasons, pool, snapshot, now)
      }
    }

    let decision = poolDecisions.get(pool.poolId)
    if (!decision) {
      decision = scorePool(
        pool,
        snapshot,
        devinPools.has(pool.poolId),
        mode,
        now,
        input.activitySchedule
      )
      poolDecisions.set(pool.poolId, decision)
    }
    const { priority, urgencyWindow } = decision
    // Issue #260: while the pool's near-reset upgrade window is open, a
    // candidate's configured per-tier fit adds a bounded bonus on top of the
    // ordinary affinity term. Capability gates above are unchanged.
    const resetFitPoints = decision.resetFitActive ? (candidate.resetFitBonus?.[taskTier] ?? 0) : 0
    const breakdown = decision.breakdown(
      candidate.taskAffinity[taskTier] ?? 50,
      resetFitPoints,
      candidate.paceSensitivity ?? 1
    )
    return {
      candidateId: candidate.candidateId,
      agent: candidate.agent,
      profile: candidate.profile,
      ...(candidate.modelId ? { modelId: candidate.modelId } : {}),
      poolId: candidate.poolId,
      eligible: true,
      skipReasons: [],
      breakdown,
      ...(priority ? { priority } : {}),
      summary: buildEligibleSummary(
        pool,
        snapshot,
        breakdown,
        now,
        urgencyWindow,
        decision.urgencyEffectiveRemainingMs ?? undefined
      )
    }
  })

  ranked.sort((a, b) => {
    if (a.eligible !== b.eligible) {
      return a.eligible ? -1 : 1
    }
    if (!a.eligible && !b.eligible) {
      return compareStrings(a.candidateId, b.candidateId)
    }
    const resetA = a.priority?.level === 'P0' ? a.priority.resetsAt : Infinity
    const resetB = b.priority?.level === 'P0' ? b.priority.resetsAt : Infinity
    if (resetA !== resetB) {
      return resetA - resetB
    }
    const scoreDiff = (b.breakdown?.quantizedScore ?? 0) - (a.breakdown?.quantizedScore ?? 0)
    if (scoreDiff !== 0) {
      return scoreDiff
    }
    const snapA = normalizedSnapshots[a.poolId]
    const snapB = normalizedSnapshots[b.poolId]
    const inFlightDiff = (snapA?.activeInFlight ?? 0) - (snapB?.activeInFlight ?? 0)
    if (inFlightDiff !== 0) {
      return inFlightDiff
    }
    const relDiff =
      OBSERVATION_RELIABILITY[snapB?.source ?? 'unknown'] -
      OBSERVATION_RELIABILITY[snapA?.source ?? 'unknown']
    if (relDiff !== 0) {
      return relDiff
    }
    // Ranked scores are quantized to whole points, so a same-pool affinity gap can disappear
    // above this line. Compare the raw tier affinity before the ID tie-break: it is a plain
    // value comparison, so it stays transitive (a same-pool special case here would not be),
    // and it cannot outrank a genuine cross-pool score difference because that is decided first.
    const affinityDiff =
      affinityByCandidateId.get(b.candidateId)! - affinityByCandidateId.get(a.candidateId)!
    if (affinityDiff !== 0) {
      return affinityDiff
    }
    return compareStrings(a.candidateId, b.candidateId)
  })

  const topEligible = ranked.find((entry) => entry.eligible) ?? null
  return {
    schemaVersion: 1,
    decisionId: input.decisionId ?? `dec_${now}`,
    decidedAt: now,
    mode,
    taskTier,
    requiredCapabilities,
    selectedCandidateId: topEligible?.candidateId ?? null,
    rankedCandidates: ranked,
    poolSnapshots: normalizedSnapshots
  }
}
