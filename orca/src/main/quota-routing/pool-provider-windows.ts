import type { PoolWindowObservation, QuotaPoolConfig } from '../../shared/agent-quota-routing-types'
import type { ProviderRateLimits } from '../../shared/rate-limit-types'

/** The live provider sample a pool's windows were read from, or the absence of one. */
export type BoundProviderWindows =
  | {
      source: 'live_quota'
      observedAt: number
      primary: PoolWindowObservation | null
      secondary: PoolWindowObservation | null
    }
  | { source: 'unknown'; observedAt: number; primary: null; secondary: null }

function toActivePoolWindow(
  window: ProviderRateLimits['session'] | null | undefined,
  observedAt: number,
  now: number
): PoolWindowObservation | null {
  if (!window) {
    return null
  }
  if (window.resetsAt !== null && window.resetsAt <= now) {
    return null
  }
  // `observedAt` travels with the window: a cache that only proves when one window was seen
  // must not let a sibling inherit that freshness.
  return {
    observedAt,
    usedPercent: window.usedPercent,
    windowMinutes: window.windowMinutes,
    resetsAt: window.resetsAt
  }
}

/**
 * Reads a pool's windows out of one provider sample. A bucket-addressed pool takes its primary
 * window from the named bucket; every other pool takes session/weekly(monthly).
 */
export function bindProviderWindows(
  pool: QuotaPoolConfig,
  providerLimits: ProviderRateLimits | null,
  now: number
): BoundProviderWindows {
  const unknown: BoundProviderWindows = {
    source: 'unknown',
    observedAt: now,
    primary: null,
    secondary: null
  }
  if (!providerLimits) {
    return unknown
  }
  let primary: PoolWindowObservation | null = null
  let secondary: PoolWindowObservation | null = null
  if (pool.rateLimitSource?.bucket) {
    const bucket = providerLimits.buckets?.find(
      (entry) => entry.name === pool.rateLimitSource?.bucket
    )
    primary = toActivePoolWindow(bucket, providerLimits.updatedAt, now)
  } else {
    primary = toActivePoolWindow(providerLimits.session, providerLimits.updatedAt, now)
    secondary = toActivePoolWindow(
      providerLimits.weekly ?? providerLimits.monthly,
      providerLimits.updatedAt,
      now
    )
  }
  if (providerLimits.updatedAt > 0 && (primary || secondary)) {
    return {
      source: 'live_quota',
      observedAt: providerLimits.updatedAt,
      primary,
      secondary
    }
  }
  return unknown
}

/** A provider sample is usable as live quota only while it is recent and its status is ok. */
export function isProviderSampleFresh(
  providerLimits: ProviderRateLimits,
  now: number,
  staleThresholdMs: number
): boolean {
  return providerLimits.status === 'ok' && now - providerLimits.updatedAt <= staleThresholdMs
}
