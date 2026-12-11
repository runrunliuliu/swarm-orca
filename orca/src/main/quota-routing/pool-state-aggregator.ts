import type {
  AgentCandidateConfig,
  PoolObservationSource,
  PoolRuntimeSnapshot,
  PoolWindowObservation,
  QuotaPoolConfig,
  QuotaRateLimitProvider
} from '../../shared/agent-quota-routing-types'
import type { ProviderRateLimits, RateLimitState, RateLimitWindow } from '../../shared/rate-limit-types'
import { STALE_THRESHOLD_MS } from '../rate-limits/service/service-types'
import {
  DEFAULT_OBSERVED_WINDOW_STALE_MS,
  type ObservedPoolWindowRecord
} from './observed-window-cache'
import {
  readPiSoftBudgetUsage,
  readTokenSoftBudgetUsage,
  type PiUsageCacheReader,
  type TokenUsageCacheReader
} from './pi-soft-budget'

export const DEFAULT_LAUNCH_RESERVATION_TTL_MS = 10_000

export type ActiveAgentTerminal = {
  agent: string
  profile?: string | null
}

export type PoolStateAggregatorDeps = {
  getRateLimitState?: () => RateLimitState | null
  getProviderRuntime?: (provider: QuotaRateLimitProvider) => 'host' | 'wsl' | null
  getPiUsageReader?: () => PiUsageCacheReader | null
  getDevinUsageReader?: () => TokenUsageCacheReader | null
  getCodebuddyUsageReader?: () => TokenUsageCacheReader | null
  getObservedWindow?: (poolId: string, now: number) => ObservedPoolWindowRecord | null
  getActiveAgentTerminals?: () => readonly ActiveAgentTerminal[]
  reservationTtlMs?: number
  staleThresholdMs?: number
}

type CooldownEntry = {
  until: number
  reason: string
}

type ReservationEntry = {
  expiresAt: number
}

function getProviderRateLimits(
  state: RateLimitState | null,
  provider: QuotaRateLimitProvider
): ProviderRateLimits | null {
  if (!state) {
    return null
  }
  switch (provider) {
    case 'codex':
      return state.codex
    case 'antigravity':
      return state.antigravity
    case 'gemini':
      return state.gemini
    case 'claude':
      return state.claude
    case 'cursor':
      return state.cursor
    case 'grok':
      return state.grok
    case 'kimi':
      return state.kimi
    case 'minimax':
      return state.minimax
    case 'opencode-go':
      return state.opencodeGo
    case 'zcode':
      return state.zcode
  }
}

function toActivePoolWindow(
  window: RateLimitWindow | null | undefined,
  now: number
): PoolWindowObservation | null {
  if (!window) {
    return null
  }
  if (window.resetsAt !== null && window.resetsAt <= now) {
    return null
  }
  return {
    usedPercent: window.usedPercent,
    windowMinutes: window.windowMinutes,
    resetsAt: window.resetsAt
  }
}

function resolvePoolIdForTerminal(
  terminal: ActiveAgentTerminal,
  candidates: readonly AgentCandidateConfig[]
): string | null {
  const matchingAgent = candidates.filter((candidate) => candidate.agent === terminal.agent)
  if (matchingAgent.length === 0) {
    return null
  }
  if (terminal.profile) {
    const exact = matchingAgent.find(
      (candidate) =>
        candidate.profile === terminal.profile || candidate.modelId === terminal.profile
    )
    return exact ? exact.poolId : null
  }
  const distinctPools = new Set(matchingAgent.map((candidate) => candidate.poolId))
  if (distinctPools.size === 1) {
    return matchingAgent[0].poolId
  }
  // When multiple distinct pools share one agent and the terminal carries no profile,
  // only attribute to an explicit "default" profile; never guess by config array order.
  const defaultMatches = matchingAgent.filter((candidate) => candidate.profile === 'default')
  if (defaultMatches.length === 1) {
    return defaultMatches[0].poolId
  }
  return null
}

export class PoolStateAggregator {
  private readonly cooldowns = new Map<string, CooldownEntry>()
  private readonly reservations = new Map<string, ReservationEntry[]>()
  private readonly errorCounts = new Map<string, number>()
  private readonly reservationTtlMs: number
  private readonly staleThresholdMs: number

  constructor(private readonly deps: PoolStateAggregatorDeps = {}) {
    this.reservationTtlMs = deps.reservationTtlMs ?? DEFAULT_LAUNCH_RESERVATION_TTL_MS
    this.staleThresholdMs = deps.staleThresholdMs ?? STALE_THRESHOLD_MS
  }

  setCooldown(poolId: string, durationSec: number, reason: string, now = Date.now()): void {
    const clampedSec = Math.max(0, durationSec)
    if (clampedSec === 0) {
      this.cooldowns.delete(poolId)
      return
    }
    this.cooldowns.set(poolId, {
      until: now + clampedSec * 1000,
      reason
    })
  }

  clearCooldown(poolId: string): boolean {
    return this.cooldowns.delete(poolId)
  }

  recordError(poolId: string): number {
    const next = (this.errorCounts.get(poolId) ?? 0) + 1
    this.errorCounts.set(poolId, next)
    return next
  }

  clearErrors(poolId: string): void {
    this.errorCounts.delete(poolId)
  }

  clearPoolState(poolId: string): void {
    this.cooldowns.delete(poolId)
    this.reservations.delete(poolId)
    this.errorCounts.delete(poolId)
  }

  prunePools(validPoolIds: ReadonlySet<string>): void {
    for (const poolId of this.cooldowns.keys()) {
      if (!validPoolIds.has(poolId)) {
        this.cooldowns.delete(poolId)
      }
    }
    for (const poolId of this.reservations.keys()) {
      if (!validPoolIds.has(poolId)) {
        this.reservations.delete(poolId)
      }
    }
    for (const poolId of this.errorCounts.keys()) {
      if (!validPoolIds.has(poolId)) {
        this.errorCounts.delete(poolId)
      }
    }
  }

  reserveLaunch(poolId: string, now = Date.now()): void {
    const list = this.pruneReservations(poolId, now)
    list.push({ expiresAt: now + this.reservationTtlMs })
    this.reservations.set(poolId, list)
  }

  private pruneReservations(poolId: string, now: number): ReservationEntry[] {
    const existing = this.reservations.get(poolId)
    if (!existing || existing.length === 0) {
      return []
    }
    const active = existing.filter((entry) => entry.expiresAt > now)
    if (active.length === 0) {
      this.reservations.delete(poolId)
    } else {
      this.reservations.set(poolId, active)
    }
    return active
  }

  private getActiveCooldown(poolId: string, now: number): CooldownEntry | null {
    const entry = this.cooldowns.get(poolId)
    if (!entry) {
      return null
    }
    if (entry.until <= now) {
      this.cooldowns.delete(poolId)
      return null
    }
    return entry
  }

  collectSnapshots(
    pools: readonly QuotaPoolConfig[],
    candidates: readonly AgentCandidateConfig[],
    now = Date.now()
  ): Record<string, PoolRuntimeSnapshot> {
    const rateLimitState = this.deps.getRateLimitState?.() ?? null
    const piUsageReader = this.deps.getPiUsageReader?.() ?? null
    const devinUsageReader = this.deps.getDevinUsageReader?.() ?? null
    const codebuddyUsageReader = this.deps.getCodebuddyUsageReader?.() ?? null
    const activeTerminals = this.deps.getActiveAgentTerminals?.() ?? []

    const terminalCountsByPool = new Map<string, number>()
    for (const terminal of activeTerminals) {
      const poolId = resolvePoolIdForTerminal(terminal, candidates)
      if (!poolId) {
        continue
      }
      terminalCountsByPool.set(poolId, (terminalCountsByPool.get(poolId) ?? 0) + 1)
    }

    const snapshots: Record<string, PoolRuntimeSnapshot> = {}

    for (const pool of pools) {
      const cooldown = this.getActiveCooldown(pool.poolId, now)
      const activeReservations = this.pruneReservations(pool.poolId, now).length
      const activeInFlight = (terminalCountsByPool.get(pool.poolId) ?? 0) + activeReservations
      const recentErrorCount = this.errorCounts.get(pool.poolId) ?? 0

      let source: PoolObservationSource = 'cooldown_only'
      let isStale = false
      let observedAt = now
      let primaryWindow: PoolWindowObservation | null = null
      let secondaryWindow: PoolWindowObservation | null = null
      let localBudgetUsedPercent: number | null = null
      let localBudgetCostSource: PoolRuntimeSnapshot['localBudgetCostSource'] = null

      if (pool.rateLimitSource) {
        const expectedRuntime = pool.rateLimitSource.runtime
        const observedRuntime =
          expectedRuntime !== undefined
            ? (this.deps.getProviderRuntime?.(pool.rateLimitSource.provider) ?? null)
            : null
        const runtimeMismatch =
          expectedRuntime !== undefined &&
          observedRuntime !== null &&
          observedRuntime !== expectedRuntime

        const providerLimits = runtimeMismatch
          ? null
          : getProviderRateLimits(rateLimitState, pool.rateLimitSource.provider)

        let candidatePrimary: PoolWindowObservation | null = null
        let candidateSecondary: PoolWindowObservation | null = null
        if (providerLimits) {
          if (pool.rateLimitSource.bucket) {
            const bucket = providerLimits.buckets?.find(
              (entry) => entry.name === pool.rateLimitSource?.bucket
            )
            candidatePrimary = toActivePoolWindow(bucket, now)
          } else {
            candidatePrimary = toActivePoolWindow(providerLimits.session, now)
            candidateSecondary = toActivePoolWindow(
              providerLimits.weekly ?? providerLimits.monthly,
              now
            )
          }
        }
        if (
          providerLimits &&
          providerLimits.updatedAt > 0 &&
          (candidatePrimary || candidateSecondary)
        ) {
          source = 'live_quota'
          observedAt = providerLimits.updatedAt
          primaryWindow = candidatePrimary
          secondaryWindow = candidateSecondary
          isStale =
            providerLimits.status !== 'ok' ||
            now - providerLimits.updatedAt > this.staleThresholdMs
        } else {
          source = 'unknown'
          primaryWindow = null
          secondaryWindow = null
        }
      }

      if (source !== 'live_quota' && pool.kind === 'window') {
        const observed = this.deps.getObservedWindow?.(pool.poolId, now) ?? null
        if (observed && (observed.primaryWindow || observed.secondaryWindow)) {
          source = 'live_quota'
          observedAt = observed.observedAt
          primaryWindow = observed.primaryWindow
          secondaryWindow = observed.secondaryWindow
          isStale = now - observed.observedAt > DEFAULT_OBSERVED_WINDOW_STALE_MS
        }
      }

      if (source !== 'live_quota' && pool.softBudget) {
        const reading =
          pool.softBudget.usageProvider === 'pi'
            ? readPiSoftBudgetUsage(pool.softBudget, piUsageReader, now)
            : pool.softBudget.usageProvider === 'devin'
              ? readTokenSoftBudgetUsage(pool.softBudget, devinUsageReader, now)
              : readTokenSoftBudgetUsage(pool.softBudget, codebuddyUsageReader, now)
        localBudgetUsedPercent = reading.usedPercent
        localBudgetCostSource = reading.costSource
        source = reading.usedPercent !== null ? 'local_budget' : 'unknown'
      } else if (!pool.rateLimitSource && !pool.softBudget) {
        source = 'cooldown_only'
      }

      snapshots[pool.poolId] = {
        poolId: pool.poolId,
        observedAt,
        source,
        isStale,
        primaryWindow,
        secondaryWindow,
        localBudgetUsedPercent,
        ...(localBudgetCostSource !== null ? { localBudgetCostSource } : {}),
        activeInFlight,
        cooldownUntil: cooldown?.until ?? null,
        cooldownReason: cooldown?.reason ?? null,
        recentErrorCount
      }
    }

    return snapshots
  }
}
