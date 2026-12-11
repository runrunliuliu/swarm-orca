import type {
  LocalBudgetCostSource,
  PoolRuntimeSnapshot,
  PoolWindowObservation,
  QuotaRoutingPoolStatus
} from '../../../../shared/agent-quota-routing-types'

export type QuotaLevel = 'normal' | 'warning' | 'danger'
export type PoolHealth = 'healthy' | 'warning' | 'blocked'
export type PoolFilter = 'all' | 'healthy' | 'cooling'

/** `usedPercent` is "not reported" for an expired window or one with no data; never render it as 0%. */
export function liveWindowUsedPercent(
  window: PoolWindowObservation | null,
  now: number
): number | null {
  if (!window || (window.resetsAt !== null && window.resetsAt <= now)) {
    return null
  }
  return window.usedPercent
}

export function quotaLevel(usedPercent: number): QuotaLevel {
  if (usedPercent >= 90) {
    return 'danger'
  }
  return usedPercent >= 70 ? 'warning' : 'normal'
}

export function isPoolCoolingDown(snapshot: PoolRuntimeSnapshot, now: number): boolean {
  return snapshot.cooldownUntil !== null && snapshot.cooldownUntil > now
}

export function poolHealth(pool: QuotaRoutingPoolStatus, now: number): PoolHealth {
  const { config, snapshot } = pool
  if (
    snapshot.activeInFlight >= config.maxConcurrency ||
    (snapshot.source === 'live_quota' && !snapshot.isStale && hasExhaustedWindow(snapshot, now)) ||
    (snapshot.localBudgetUsedPercent !== null && snapshot.localBudgetUsedPercent >= 100)
  ) {
    return 'blocked'
  }
  if (
    isPoolCoolingDown(snapshot, now) ||
    snapshot.source === 'cooldown_only' ||
    snapshot.source === 'unknown' ||
    snapshot.isStale ||
    snapshot.recentErrorCount > 0 ||
    (snapshot.localBudgetUsedPercent !== null && snapshot.localBudgetUsedPercent >= 70) ||
    hasWindowAtOrAbove(snapshot, now, 70)
  ) {
    return 'warning'
  }
  return 'healthy'
}

function hasExhaustedWindow(snapshot: PoolRuntimeSnapshot, now: number): boolean {
  const primary = liveWindowUsedPercent(snapshot.primaryWindow, now)
  const secondary = liveWindowUsedPercent(snapshot.secondaryWindow, now)
  return (primary !== null && primary >= 98) || (secondary !== null && secondary >= 99)
}

function hasWindowAtOrAbove(snapshot: PoolRuntimeSnapshot, now: number, level: number): boolean {
  return [snapshot.primaryWindow, snapshot.secondaryWindow].some((window) => {
    const used = liveWindowUsedPercent(window, now)
    return used !== null && used >= level
  })
}

export function formatRemainingDuration(ms: number): string {
  const sec = Math.max(0, Math.ceil(ms / 1000))
  if (sec < 60) {
    return `${sec}s`
  }
  const minutes = Math.ceil(sec / 60)
  if (minutes < 60) {
    return `${minutes}m`
  }
  const hours = Math.floor(minutes / 60)
  const remMin = minutes % 60
  if (hours < 24) {
    return remMin > 0 ? `${hours}h ${remMin}m` : `${hours}h`
  }
  const days = Math.floor(hours / 24)
  const remHours = hours % 24
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`
}

export function formatWindowLabel(windowMinutes: number): string {
  if (windowMinutes % 1440 === 0) {
    return `${windowMinutes / 1440}d`
  }
  if (windowMinutes % 60 === 0) {
    return `${windowMinutes / 60}h`
  }
  return `${windowMinutes}m`
}

export function formatCostSource(source: LocalBudgetCostSource | null | undefined): string | null {
  return source && source !== 'unknown' ? source : null
}
