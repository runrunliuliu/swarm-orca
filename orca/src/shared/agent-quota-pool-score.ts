import {
  collectEffectiveWindowDurations,
  type EffectiveWindowDuration
} from './agent-quota-activity-schedule'
import { isOffPeakDiscountActive } from './agent-quota-off-peak-discount'
import {
  AGENT_QUOTA_RESET_FIT_MAX_POINTS,
  type CandidateScoreBreakdown,
  type PoolPriority,
  type PoolRuntimeSnapshot,
  type PoolWindowObservation,
  type QuotaActivityScheduleConfig,
  type QuotaCostTier,
  type QuotaPoolConfig,
  type RoutingMode
} from './agent-quota-routing-types'

export { isOffPeakDiscountActive }

const COST_TIER_SCORE: Record<QuotaCostTier, number> = {
  free: 30,
  subscription: 20,
  credits: 0
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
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

// P0 rescues long-cycle quota only; short windows stay in ordinary scoring.
// `effectiveMinutes` is the advisory activity-schedule threshold (issue #350):
// the same rescue expressed in weighted active minutes instead of wall minutes.
const RESCUE_LIMITS = new Map([
  [1440, { minutes: 240, effectiveMinutes: 180, minimum: 25 }],
  [10080, { minutes: 1440, effectiveMinutes: 840, minimum: 20 }]
])
// A cached banner can inform scoring for a day, but not override scoring for that long.
const RESCUE_MAX_AGE_MS = 30 * 60_000

// Issue #260 near-reset upgrade (advisory only, Devin window pools): the
// bonus unlocks only while BOTH the daily and weekly windows are freshly
// observed with enough remaining quota and at least one is close to reset.
// Thresholds mirror the P0 rescue limits so "close to reset" and "enough
// headroom" mean the same thing in both places.
const RESET_FIT_WINDOW_LIMITS = new Map([
  [1440, { nearResetMinutes: 240, minRemainingPercent: 25 }],
  [10080, { nearResetMinutes: 1440, minRemainingPercent: 20 }]
])

/** Whether the snapshot's labelled daily+weekly windows satisfy the
 *  near-reset upgrade precondition. Any missing, stale, summary-only or
 *  over-used window closes the window for every candidate on the pool. */
export function resetFitWindowActive(
  snapshot: PoolRuntimeSnapshot,
  now: number
): boolean {
  if (snapshot.isStale || snapshot.observationIsAttributed === false) {
    return false
  }
  const byMinutes = new Map<number, PoolWindowObservation>()
  for (const window of [snapshot.primaryWindow, snapshot.secondaryWindow]) {
    if (
      window !== null &&
      window.provenance !== 'summary' &&
      RESET_FIT_WINDOW_LIMITS.has(window.windowMinutes)
    ) {
      byMinutes.set(window.windowMinutes, window)
    }
  }
  if (![...RESET_FIT_WINDOW_LIMITS.keys()].every((minutes) => byMinutes.has(minutes))) {
    return false
  }
  let nearReset = false
  for (const [minutes, window] of byMinutes) {
    const limit = RESET_FIT_WINDOW_LIMITS.get(minutes)
    if (!limit) {
      return false
    }
    const { observedAt, resetsAt, usedPercent } = window
    if (
      observedAt === undefined ||
      !Number.isFinite(observedAt) ||
      observedAt <= 0 ||
      observedAt > now ||
      now - observedAt >= RESCUE_MAX_AGE_MS ||
      resetsAt === null ||
      !Number.isFinite(resetsAt) ||
      resetsAt <= now ||
      !Number.isFinite(usedPercent) ||
      usedPercent < 0 ||
      usedPercent > 100 ||
      100 - usedPercent < limit.minRemainingPercent
    ) {
      return false
    }
    if (resetsAt - now <= limit.nearResetMinutes * 60_000) {
      nearReset = true
    }
  }
  return nearReset
}

function poolPriority(
  snapshot: PoolRuntimeSnapshot,
  requiresDailyAndWeekly: boolean,
  bonus: number,
  now: number,
  effectiveDurations?: ReadonlyMap<PoolWindowObservation, EffectiveWindowDuration>
): PoolPriority {
  const fallback: PoolPriority = { level: bonus > 0 ? 'P1' : 'P2' }
  if (snapshot.isStale) {
    return fallback
  }
  // P0 overrides score, so it needs evidence whose origin is known. An unattributed
  // observation is indistinguishable from an unrelated terminal printing similar text.
  if (snapshot.observationIsAttributed === false) {
    return fallback
  }
  // Unlabelled summaries (e.g. a Devin banner with no period tag) inform
  // scoring but can never satisfy a labelled-window rescue requirement.
  const windows = [snapshot.primaryWindow, snapshot.secondaryWindow].filter(
    (w): w is PoolWindowObservation => w !== null && w.provenance !== 'summary'
  )
  if (
    requiresDailyAndWeekly &&
    ![1440, 10080].every((minutes) => windows.some((w) => w.windowMinutes === minutes))
  ) {
    return fallback
  }
  let validUntil = Number.POSITIVE_INFINITY
  let effectiveRemainingPercent = 100
  for (const window of windows) {
    const { observedAt, resetsAt, usedPercent } = window
    if (
      observedAt === undefined ||
      !Number.isFinite(observedAt) ||
      observedAt <= 0 ||
      observedAt > now ||
      now - observedAt >= RESCUE_MAX_AGE_MS ||
      resetsAt === null ||
      !Number.isFinite(resetsAt) ||
      resetsAt <= now ||
      !Number.isFinite(usedPercent) ||
      usedPercent < 0 ||
      usedPercent > 100
    ) {
      return fallback
    }
    validUntil = Math.min(validUntil, resetsAt, observedAt + RESCUE_MAX_AGE_MS)
    effectiveRemainingPercent = Math.min(effectiveRemainingPercent, 100 - usedPercent)
  }
  let priority: PoolPriority = fallback
  for (const window of windows) {
    const { windowMinutes, resetsAt } = window
    const limit = RESCUE_LIMITS.get(windowMinutes)
    if (!limit || resetsAt === null) {
      continue
    }
    const effective = effectiveDurations?.get(window)
    const hits = effective
      ? // Activity schedule: threshold is weighted active minutes, and P0 still
        // requires positive lag — remaining quota share must exceed the
        // window's remaining effective-time share for any custom weights.
        effective.remainingMs <= limit.effectiveMinutes * 60_000 &&
        effectiveRemainingPercent >= limit.minimum &&
        effectiveRemainingPercent / 100 > effective.remainingMs / effective.totalMs
      : resetsAt - now <= limit.minutes * 60_000 && effectiveRemainingPercent >= limit.minimum
    if (hits && (priority.level !== 'P0' || resetsAt < priority.resetsAt)) {
      priority = {
        level: 'P0',
        windowMinutes,
        resetsAt,
        effectiveRemainingPercent,
        validUntil
      }
    }
  }
  return priority
}

function computeWindowResetUrgencyBonus(
  window: PoolWindowObservation | null,
  effectiveRemaining: number,
  now: number,
  effectiveDurations?: ReadonlyMap<PoolWindowObservation, EffectiveWindowDuration>
): number {
  if (!window || window.resetsAt === null || window.resetsAt <= now || window.windowMinutes <= 0) {
    return 0
  }
  const effective = effectiveDurations?.get(window)
  const timeLeftRatio =
    effective && effective.totalMs > 0
      ? clamp(effective.remainingMs / effective.totalMs, 0, 1)
      : clamp((window.resetsAt - now) / (window.windowMinutes * 60_000), 0, 1)
  const elapsedRatio = 1 - timeLeftRatio
  const lag = Math.max(0, windowQuotaRemaining(window) - timeLeftRatio)
  const actionableLag = Math.min(lag, effectiveRemaining)
  return maxWindowBonus(window.windowMinutes) * actionableLag * elapsedRatio * elapsedRatio
}

function computeResetUrgencyBonus(
  snapshot: PoolRuntimeSnapshot,
  now: number,
  effectiveDurations?: ReadonlyMap<PoolWindowObservation, EffectiveWindowDuration>
): { bonus: number; window: PoolWindowObservation | null } {
  const activeWindows = [snapshot.primaryWindow, snapshot.secondaryWindow].filter(
    (w): w is PoolWindowObservation => w !== null && (w.resetsAt === null || w.resetsAt > now)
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
    now,
    effectiveDurations
  )
  const secondaryBonus = computeWindowResetUrgencyBonus(
    snapshot.secondaryWindow,
    effectiveRemaining,
    now,
    effectiveDurations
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

// Issue #434: a window burning quota ahead of its elapsed time sheds points.
// The pool-level value is capped like the 15-point urgency term; the per
// candidate value is capped at 25, the same scale as inFlightPenalty.
const MAX_POOL_PACE_PENALTY = 10
const MAX_EFFECTIVE_PACE_PENALTY = 25

function computeWindowPacePenalty(
  window: PoolWindowObservation,
  now: number,
  effectiveDurations?: ReadonlyMap<PoolWindowObservation, EffectiveWindowDuration>
): number {
  if (
    window.resetsAt === null ||
    !Number.isFinite(window.resetsAt) ||
    window.resetsAt <= now ||
    !Number.isFinite(window.windowMinutes) ||
    window.windowMinutes <= 0 ||
    !Number.isFinite(window.usedPercent)
  ) {
    return 0
  }
  const effective = effectiveDurations?.get(window)
  const timeLeftRatio =
    effective && effective.totalMs > 0
      ? clamp(effective.remainingMs / effective.totalMs, 0, 1)
      : clamp((window.resetsAt - now) / (window.windowMinutes * 60_000), 0, 1)
  // Linear overrun, deliberately not the `lag` mirror: early over-consumption
  // (e.g. 30% used a seventh into a 7d window) must register too.
  const overrun = clamp(timeLeftRatio - windowQuotaRemaining(window), 0, 1)
  return maxWindowBonus(window.windowMinutes) * overrun
}

function computePacePenalty(
  snapshot: PoolRuntimeSnapshot,
  now: number,
  effectiveDurations?: ReadonlyMap<PoolWindowObservation, EffectiveWindowDuration>
): number {
  let worst = 0
  for (const window of [snapshot.primaryWindow, snapshot.secondaryWindow]) {
    if (window !== null) {
      worst = Math.max(worst, computeWindowPacePenalty(window, now, effectiveDurations))
    }
  }
  return Math.min(MAX_POOL_PACE_PENALTY, worst)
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
        (w): w is PoolWindowObservation => w !== null && (w.resetsAt === null || w.resetsAt > now)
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

function roundTwoDecimals(value: number): number {
  return Math.round(value * 100) / 100
}

export function scorePool(
  pool: QuotaPoolConfig,
  snapshot: PoolRuntimeSnapshot,
  devin: boolean,
  mode: RoutingMode,
  now: number,
  activitySchedule?: QuotaActivityScheduleConfig
): {
  priority?: PoolPriority
  urgencyWindow: PoolWindowObservation | null
  urgencyEffectiveRemainingMs: number | null
  /** Issue #260: the near-reset upgrade window is open for this pool —
   *  advisory mode, a Devin window pool, fresh daily+weekly quota with
   *  headroom and at least one window near reset. */
  resetFitActive: boolean
  breakdown: (
    affinity: number,
    resetFitPoints?: number,
    paceSensitivity?: number
  ) => CandidateScoreBreakdown
} {
  const live = pool.kind === 'window' && snapshot.source === 'live_quota'
  // Activity weighting is advisory-only; auto mode always scores wall clock.
  const schedule = mode === 'advisory' ? activitySchedule : undefined
  const effectiveDurations =
    schedule && live
      ? collectEffectiveWindowDurations(
          [snapshot.primaryWindow, snapshot.secondaryWindow],
          now,
          schedule
        )
      : undefined
  const { bonus: resetUrgencyBonus, window } = live
    ? computeResetUrgencyBonus(snapshot, now, effectiveDurations)
    : { bonus: 0, window: null }
  let priority: PoolPriority | undefined
  if (mode === 'advisory') {
    const requiresBoth = devin || pool.softBudget?.usageProvider === 'devin'
    priority = live
      ? poolPriority(snapshot, requiresBoth, resetUrgencyBonus, now, effectiveDurations)
      : { level: 'P2' }
  }
  const costTierScore = computeCostTierScore(pool, now)
  const headroomScore = computeHeadroomScore(pool, snapshot, now)
  const inFlightPenalty =
    25 * clamp(Math.max(0, snapshot.activeInFlight) / pool.maxConcurrency, 0, 1)
  const softBudgetOverrunPenalty =
    snapshot.localBudgetUsedPercent !== null && snapshot.localBudgetUsedPercent >= 100 ? 30 : 0
  const healthPenalty = Math.min(20, Math.max(0, snapshot.recentErrorCount) * 5)
  const uncertaintyPenalty = computeUncertaintyPenalty(snapshot)
  const poolPacePenalty = live ? computePacePenalty(snapshot, now, effectiveDurations) : 0
  const resetFitActive =
    mode === 'advisory' && devin && live ? resetFitWindowActive(snapshot, now) : false

  function breakdown(
    affinity: number,
    resetFitPoints = 0,
    paceSensitivity = 1
  ): CandidateScoreBreakdown {
    const taskAffinityScore = 25 * (clamp(affinity, 0, 100) / 100)
    const resetFitBonus = resetFitActive
      ? clamp(resetFitPoints, 0, AGENT_QUOTA_RESET_FIT_MAX_POINTS)
      : 0
    const pacePenalty = Math.min(
      MAX_EFFECTIVE_PACE_PENALTY,
      Math.max(0, poolPacePenalty * paceSensitivity)
    )
    const totalScore =
      costTierScore +
      headroomScore +
      resetUrgencyBonus +
      taskAffinityScore +
      resetFitBonus -
      inFlightPenalty -
      softBudgetOverrunPenalty -
      healthPenalty -
      uncertaintyPenalty -
      pacePenalty

    return {
      costTierScore: roundTwoDecimals(costTierScore),
      headroomScore: roundTwoDecimals(headroomScore),
      resetUrgencyBonus: roundTwoDecimals(resetUrgencyBonus),
      taskAffinityScore: roundTwoDecimals(taskAffinityScore),
      resetFitBonus: roundTwoDecimals(resetFitBonus),
      inFlightPenalty: roundTwoDecimals(inFlightPenalty),
      softBudgetOverrunPenalty: roundTwoDecimals(softBudgetOverrunPenalty),
      healthPenalty: roundTwoDecimals(healthPenalty),
      uncertaintyPenalty: roundTwoDecimals(uncertaintyPenalty),
      pacePenalty: roundTwoDecimals(pacePenalty),
      totalScore: roundTwoDecimals(totalScore),
      quantizedScore: Math.round(totalScore)
    }
  }
  const urgencyWindow = priority?.level === 'P0' ? null : window
  return {
    priority,
    urgencyWindow,
    resetFitActive,
    urgencyEffectiveRemainingMs: urgencyWindow
      ? (effectiveDurations?.get(urgencyWindow)?.remainingMs ?? null)
      : null,
    breakdown
  }
}
