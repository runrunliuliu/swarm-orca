import type {
  AgentCandidateConfig,
  CandidateScoreBreakdown,
  CandidateSkipReason,
  PoolObservationSource,
  PoolRuntimeSnapshot,
  PoolWindowObservation,
  QuotaCostTier,
  QuotaPoolConfig,
  QuotaPoolOffPeakDiscount,
  RankedCandidate,
  RoutingDecisionSnapshot,
  RoutingMode,
  TaskTier
} from './agent-quota-routing-types'

export type RankCandidatesInput = {
  pools: readonly QuotaPoolConfig[]
  candidates: readonly AgentCandidateConfig[]
  poolSnapshots: Readonly<Record<string, PoolRuntimeSnapshot>>
  taskTier?: TaskTier
  requiredCapabilities?: readonly string[]
  mode?: RoutingMode
  allowUnknownInAuto?: boolean
  now?: number
  decisionId?: string
}

const COST_TIER_SCORE: Record<QuotaCostTier, number> = {
  free: 30,
  subscription: 20,
  credits: 0
}

const OBSERVATION_RELIABILITY: Record<PoolObservationSource, number> = {
  live_quota: 4,
  local_budget: 3,
  cooldown_only: 2,
  unknown: 1
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function roundTwoDecimals(value: number): number {
  return Math.round(value * 100) / 100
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

function maxWindowBonus(windowMinutes: number): number {
  if (windowMinutes <= 360) {
    return 6
  }
  if (windowMinutes <= 2160) {
    return 10
  }
  return 15
}

function windowQuotaRemaining(window: PoolWindowObservation): number {
  return clamp(1 - window.usedPercent / 100, 0, 1)
}

function computeWindowResetUrgencyBonus(
  window: PoolWindowObservation | null,
  effectiveRemaining: number,
  now: number
): number {
  if (!window || window.resetsAt === null || window.resetsAt <= now || window.windowMinutes <= 0) {
    return 0
  }
  const windowMs = window.windowMinutes * 60_000
  const timeLeftRatio = clamp((window.resetsAt - now) / windowMs, 0, 1)
  const elapsedRatio = 1 - timeLeftRatio
  const lag = Math.max(0, windowQuotaRemaining(window) - timeLeftRatio)
  const actionableLag = Math.min(lag, effectiveRemaining)
  return (
    maxWindowBonus(window.windowMinutes) * actionableLag * elapsedRatio * elapsedRatio
  )
}

function computeResetUrgencyBonus(
  snapshot: PoolRuntimeSnapshot,
  now: number
): { bonus: number; window: PoolWindowObservation | null } {
  const activeWindows = [snapshot.primaryWindow, snapshot.secondaryWindow].filter(
    (w): w is PoolWindowObservation =>
      w !== null && (w.resetsAt === null || w.resetsAt > now)
  )
  if (activeWindows.length === 0) {
    return { bonus: 0, window: null }
  }
  const effectiveRemaining = Math.min(...activeWindows.map(windowQuotaRemaining))
  if (effectiveRemaining <= 0.1) {
    return { bonus: 0, window: null }
  }

  const primaryBonus = computeWindowResetUrgencyBonus(
    snapshot.primaryWindow,
    effectiveRemaining,
    now
  )
  const secondaryBonus = computeWindowResetUrgencyBonus(
    snapshot.secondaryWindow,
    effectiveRemaining,
    now
  )
  if (primaryBonus === secondaryBonus) {
    if (primaryBonus === 0) {
      return { bonus: 0, window: null }
    }
    const primaryResetsAt = snapshot.primaryWindow?.resetsAt ?? Number.POSITIVE_INFINITY
    const secondaryResetsAt = snapshot.secondaryWindow?.resetsAt ?? Number.POSITIVE_INFINITY
    return primaryResetsAt <= secondaryResetsAt
      ? { bonus: primaryBonus, window: snapshot.primaryWindow }
      : { bonus: primaryBonus, window: snapshot.secondaryWindow }
  }
  return primaryBonus > secondaryBonus
    ? { bonus: primaryBonus, window: snapshot.primaryWindow }
    : { bonus: secondaryBonus, window: snapshot.secondaryWindow }
}

function parseUtcMinutes(hhmm: string): number {
  const [hours, minutes] = hhmm.split(':').map(Number)
  return hours * 60 + minutes
}

export function isOffPeakDiscountActive(
  discount: QuotaPoolOffPeakDiscount | undefined,
  now: number
): boolean {
  if (!discount) {
    return false
  }
  const date = new Date(now)
  const currentMin = date.getUTCHours() * 60 + date.getUTCMinutes()
  const startMin = parseUtcMinutes(discount.startUtc)
  const endMin = parseUtcMinutes(discount.endUtc)
  if (startMin === endMin) {
    return false
  }
  if (startMin < endMin) {
    return currentMin >= startMin && currentMin < endMin
  }
  // Wraps past UTC midnight (e.g. 16:30 -> 00:30).
  return currentMin >= startMin || currentMin < endMin
}

function computeCostTierScore(pool: QuotaPoolConfig, now: number): number {
  const base = COST_TIER_SCORE[pool.costTier]
  if (pool.costTier === 'credits' && isOffPeakDiscountActive(pool.offPeakDiscount, now)) {
    const discountFraction = clamp(1 - (pool.offPeakDiscount?.discountMultiplier ?? 1), 0, 1)
    // Off-peak API discount narrows the gap vs subscription without outranking free/subscription.
    return base + 15 * discountFraction
  }
  return base
}

function computeHeadroomScore(
  pool: QuotaPoolConfig,
  snapshot: PoolRuntimeSnapshot,
  now: number
): number {
  if (pool.kind === 'window') {
    if (snapshot.source === 'live_quota') {
      const windows = [snapshot.primaryWindow, snapshot.secondaryWindow].filter(
        (w): w is PoolWindowObservation =>
          w !== null && (w.resetsAt === null || w.resetsAt > now)
      )
      if (windows.length > 0) {
        const maxUsed = clamp(Math.max(...windows.map((w) => w.usedPercent)), 0, 100)
        return 35 * (1 - maxUsed / 100)
      }
    }
    if (snapshot.source === 'local_budget' && snapshot.localBudgetUsedPercent !== null) {
      return 35 * Math.max(0, 1 - snapshot.localBudgetUsedPercent / 100)
    }
    return 15
  }

  if (pool.kind === 'credits') {
    if (snapshot.source === 'local_budget' && snapshot.localBudgetUsedPercent !== null) {
      // Unspent pay-per-token wallet balance is not use-it-or-lose-it headroom; cap below subscription windows.
      return 15 * Math.max(0, 1 - snapshot.localBudgetUsedPercent / 100)
    }
    return 8
  }

  // rate_limit_only: fixed base availability score; concurrency is penalized once via inFlightPenalty.
  return 25
}

function computeUncertaintyPenalty(snapshot: PoolRuntimeSnapshot): number {
  switch (snapshot.source) {
    case 'live_quota':
      return snapshot.isStale ? 4 : 0
    case 'local_budget':
      return 3
    case 'cooldown_only':
      return 6
    case 'unknown':
      return 12
  }
}

function formatDurationMinutes(ms: number): string {
  const totalSec = Math.max(1, Math.ceil(ms / 1000))
  if (totalSec < 60) {
    return `${totalSec}s`
  }
  const minutes = Math.ceil(totalSec / 60)
  if (minutes < 60) {
    return `${minutes}m`
  }
  const hours = Math.floor(minutes / 60)
  const remMin = minutes % 60
  return remMin > 0 ? `${hours}h${remMin}m` : `${hours}h`
}

function formatWindowPeriodLabel(windowMinutes: number): string {
  if (windowMinutes % 1440 === 0) {
    return `${windowMinutes / 1440}d`
  }
  if (windowMinutes % 60 === 0) {
    return `${windowMinutes / 60}h`
  }
  return `${windowMinutes}m`
}

function buildEligibleSummary(
  pool: QuotaPoolConfig,
  snapshot: PoolRuntimeSnapshot,
  breakdown: CandidateScoreBreakdown,
  now: number,
  urgencyWindow: PoolWindowObservation | null
): string {
  const parts: string[] = [pool.costTier]
  if (pool.costTier === 'credits' && isOffPeakDiscountActive(pool.offPeakDiscount, now)) {
    const offPct = Math.round((1 - (pool.offPeakDiscount?.discountMultiplier ?? 1)) * 100)
    parts.push(`off-peak ${offPct}% off`)
  }

  if (
    pool.kind === 'window' &&
    snapshot.source === 'live_quota' &&
    (snapshot.primaryWindow || snapshot.secondaryWindow)
  ) {
    const usedValues: number[] = []
    if (snapshot.primaryWindow) {
      usedValues.push(snapshot.primaryWindow.usedPercent)
    }
    if (snapshot.secondaryWindow) {
      usedValues.push(snapshot.secondaryWindow.usedPercent)
    }
    const maxUsed = Math.round(clamp(Math.max(...usedValues), 0, 100))
    parts.push(`${100 - maxUsed}% left${snapshot.isStale ? ' (stale)' : ''}`)
    if (
      breakdown.resetUrgencyBonus >= 1.5 &&
      urgencyWindow?.resetsAt &&
      urgencyWindow.resetsAt > now
    ) {
      parts.push(
        `${formatWindowPeriodLabel(urgencyWindow.windowMinutes)} resets in ${formatDurationMinutes(urgencyWindow.resetsAt - now)}`
      )
    }
  } else if (snapshot.source === 'local_budget' && snapshot.localBudgetUsedPercent !== null) {
    const pct = Math.round(snapshot.localBudgetUsedPercent)
    if (snapshot.localBudgetUsedPercent >= 100) {
      parts.push(`soft budget overrun (${pct}%)`)
    } else {
      parts.push(`budget ${pct}% used`)
    }
  } else if (snapshot.source === 'unknown') {
    parts.push('quota unknown')
  } else if (snapshot.source === 'cooldown_only') {
    parts.push('cooldown-only')
  }

  parts.push(`${snapshot.activeInFlight}/${pool.maxConcurrency} active`)
  return parts.join(' · ')
}

function buildSkippedSummary(
  skipReasons: readonly CandidateSkipReason[],
  pool: QuotaPoolConfig | undefined,
  snapshot: PoolRuntimeSnapshot | undefined,
  now: number
): string {
  const labels = skipReasons.map((reason) => {
    switch (reason) {
      case 'disabled':
        return 'disabled'
      case 'pool_missing':
        return 'pool missing'
      case 'task_tier_unsupported':
        return 'task tier unsupported'
      case 'capability_mismatch':
        return 'capability mismatch'
      case 'pool_cooldown': {
        if (snapshot?.cooldownUntil && snapshot.cooldownUntil > now) {
          return `cooldown ${formatDurationMinutes(snapshot.cooldownUntil - now)}`
        }
        return 'pool cooldown'
      }
      case 'pool_concurrency_full':
        return pool && snapshot
          ? `concurrency full (${snapshot.activeInFlight}/${pool.maxConcurrency})`
          : 'concurrency full'
      case 'pool_exhausted':
        return 'quota exhausted'
      case 'unknown_disallowed_in_auto':
        return 'quota unknown (blocked in auto)'
    }
  })
  return labels.join(' · ')
}

function compareStrings(a: string, b: string): number {
  if (a < b) {
    return -1
  }
  if (a > b) {
    return 1
  }
  return 0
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

    const costTierScore = computeCostTierScore(pool, now)
    const headroomScore = computeHeadroomScore(pool, snapshot, now)
    const resetUrgency =
      pool.kind === 'window' && snapshot.source === 'live_quota'
        ? computeResetUrgencyBonus(snapshot, now)
        : { bonus: 0, window: null }
    const resetUrgencyBonus = resetUrgency.bonus
    const affinityValue = clamp(candidate.taskAffinity[taskTier] ?? 50, 0, 100)
    const taskAffinityScore = 25 * (affinityValue / 100)
    const inFlightPenalty =
      25 * clamp(Math.max(0, snapshot.activeInFlight) / pool.maxConcurrency, 0, 1)
    const softBudgetOverrunPenalty =
      snapshot.localBudgetUsedPercent !== null && snapshot.localBudgetUsedPercent >= 100 ? 30 : 0
    const healthPenalty = Math.min(20, Math.max(0, snapshot.recentErrorCount) * 5)
    const uncertaintyPenalty = computeUncertaintyPenalty(snapshot)

    const totalScore =
      costTierScore +
      headroomScore +
      resetUrgencyBonus +
      taskAffinityScore -
      inFlightPenalty -
      softBudgetOverrunPenalty -
      healthPenalty -
      uncertaintyPenalty

    const breakdown: CandidateScoreBreakdown = {
      costTierScore: roundTwoDecimals(costTierScore),
      headroomScore: roundTwoDecimals(headroomScore),
      resetUrgencyBonus: roundTwoDecimals(resetUrgencyBonus),
      taskAffinityScore: roundTwoDecimals(taskAffinityScore),
      inFlightPenalty: roundTwoDecimals(inFlightPenalty),
      softBudgetOverrunPenalty: roundTwoDecimals(softBudgetOverrunPenalty),
      healthPenalty: roundTwoDecimals(healthPenalty),
      uncertaintyPenalty: roundTwoDecimals(uncertaintyPenalty),
      totalScore: roundTwoDecimals(totalScore),
      quantizedScore: Math.round(totalScore)
    }

    return {
      candidateId: candidate.candidateId,
      agent: candidate.agent,
      profile: candidate.profile,
      ...(candidate.modelId ? { modelId: candidate.modelId } : {}),
      poolId: candidate.poolId,
      eligible: true,
      skipReasons: [],
      breakdown,
      summary: buildEligibleSummary(pool, snapshot, breakdown, now, resetUrgency.window)
    }
  })

  ranked.sort((a, b) => {
    if (a.eligible !== b.eligible) {
      return a.eligible ? -1 : 1
    }
    if (!a.eligible && !b.eligible) {
      return compareStrings(a.candidateId, b.candidateId)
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
