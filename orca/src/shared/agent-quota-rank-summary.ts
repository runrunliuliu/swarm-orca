import type {
  CandidateScoreBreakdown,
  CandidateSkipReason,
  PoolRuntimeSnapshot,
  PoolWindowObservation,
  QuotaPoolConfig
} from './agent-quota-routing-types'
import { isOffPeakDiscountActive, nextOffPeakActivationMs } from './agent-quota-off-peak-discount'

export function formatDurationMinutes(ms: number): string {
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

export function formatWindowPeriodLabel(windowMinutes: number): string {
  if (windowMinutes % 1440 === 0) {
    return `${windowMinutes / 1440}d`
  }
  if (windowMinutes % 60 === 0) {
    return `${windowMinutes / 60}h`
  }
  return `${windowMinutes}m`
}

/** The one-line reason an eligible candidate is shown the way it is. */
export function buildEligibleSummary(
  pool: QuotaPoolConfig,
  snapshot: PoolRuntimeSnapshot,
  breakdown: CandidateScoreBreakdown,
  now: number,
  urgencyWindow: PoolWindowObservation | null,
  effectiveRemainingMs?: number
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
    const maxUsed = Math.round(Math.min(100, Math.max(0, ...usedValues)))
    parts.push(`${100 - maxUsed}% left${snapshot.isStale ? ' (stale)' : ''}`)
    if (
      breakdown.resetUrgencyBonus >= 1.5 &&
      urgencyWindow?.resetsAt &&
      urgencyWindow.resetsAt > now
    ) {
      const wallRemainingMs = urgencyWindow.resetsAt - now
      // Activity schedule (issue #350): when weighted active time left is far
      // below wall time left, say so next to the countdown.
      const activeSuffix =
        effectiveRemainingMs !== undefined && effectiveRemainingMs < 0.7 * wallRemainingMs
          ? ` (~${formatDurationMinutes(effectiveRemainingMs)} active)`
          : ''
      parts.push(
        `${formatWindowPeriodLabel(urgencyWindow.windowMinutes)} resets in ${formatDurationMinutes(wallRemainingMs)}${activeSuffix}`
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

/** The one-line reason a candidate was skipped. */
export function buildSkippedSummary(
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
      case 'auto_evolve_in_flight_unverified': {
        const failure = snapshot?.autoEvolveInFlightFailure
        if (!failure) {
          return 'auto evolve in flight unverified'
        }
        return `auto evolve in flight unverified (${failure.reason}${
          failure.detail ? `: ${failure.detail}` : ''
        })`
      }
      case 'pool_admission_held':
        return snapshot?.admission?.status === 'held'
          ? snapshot.admission.detail
          : 'missing pool policy'
      case 'outside_off_peak_window': {
        const nextMs = pool?.offPeakDiscount
          ? nextOffPeakActivationMs(pool.offPeakDiscount, now)
          : null
        return nextMs !== null
          ? `off-peak only · peak pricing, discount resumes in ${formatDurationMinutes(nextMs - now)}`
          : 'off-peak only · outside discount window'
      }
      default:
        return reason.replaceAll('_', ' ')
    }
  })
  return labels.join(' · ')
}
