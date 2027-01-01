import type {
  AgentCandidateConfig,
  AutoEvolvePoolConstraint,
  PoolObservationSource,
  PoolRuntimeSnapshot,
  PoolWindowObservation,
  QuotaPoolConfig,
  QuotaRateLimitProvider
} from '../../shared/agent-quota-routing-types'
import type { ProviderRateLimits, RateLimitState } from '../../shared/rate-limit-types'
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
import { bindProviderWindows, isProviderSampleFresh } from './pool-provider-windows'
import {
  advancePoolActivityState,
  evaluatePoolAdmission,
  initialPoolActivityState,
  type PoolActivityState
} from './pool-admission'
import { verifyAutoEvolveInFlight, type VerifyAutoEvolveLaunch } from './auto-evolve-in-flight'
import type { PoolActivityEvidence } from './pool-activity-evidence'
import {
  countPoolTerminals,
  type ActiveAgentTerminal,
  type PoolModelResolver
} from './pool-terminal-attribution'

export type { ActiveAgentTerminal, PoolModelResolver } from './pool-terminal-attribution'

export const DEFAULT_LAUNCH_RESERVATION_TTL_MS = 10_000

export type PoolStateAggregatorDeps = {
  getRateLimitState?: () => RateLimitState | null
  getProviderRuntime?: (provider: QuotaRateLimitProvider) => 'host' | 'wsl' | null
  getPiUsageReader?: () => PiUsageCacheReader | null
  getDevinUsageReader?: () => TokenUsageCacheReader | null
  getCodebuddyUsageReader?: () => TokenUsageCacheReader | null
  getTraeUsageReader?: () => TokenUsageCacheReader | null
  getObservedWindow?: (poolId: string, now: number) => ObservedPoolWindowRecord | null
  getActiveAgentTerminals?: () => readonly ActiveAgentTerminal[]
  /** AE-05 manual-activity evidence. Absent means the host cannot prove
   *  human/non-auto activity for ANY pool — configured pools must hold. */
  getPoolActivityEvidence?: (now: number) => PoolActivityEvidence
  agentModelResolver?: PoolModelResolver
  reservationTtlMs?: number
  staleThresholdMs?: number
}

type CooldownEntry = {
  until: number
  reason: string
}

type ReservationEntry = {
  expiresAt: number
  clientMutationId?: string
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

function safeGetUsageReader<T>(getter: (() => T | null) | undefined): T | null {
  if (!getter) {
    return null
  }
  try {
    return getter() ?? null
  } catch {
    return null
  }
}

export class PoolStateAggregator {
  private readonly cooldowns = new Map<string, CooldownEntry>()
  private readonly reservations = new Map<string, ReservationEntry[]>()
  private readonly errorCounts = new Map<string, number>()
  private readonly activityStates = new Map<string, PoolActivityState>()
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
    this.activityStates.delete(poolId)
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
    for (const poolId of this.activityStates.keys()) {
      if (!validPoolIds.has(poolId)) {
        this.activityStates.delete(poolId)
      }
    }
  }

  reserveLaunch(poolId: string, now = Date.now(), clientMutationId?: string): void {
    const list = this.pruneReservations(poolId, now)
    list.push({ expiresAt: now + this.reservationTtlMs, clientMutationId })
    this.reservations.set(poolId, list)
  }

  /** Drops reservations held for `clientMutationId`; undefined releases every
   *  reservation on the pool (reservations otherwise expire on their own TTL). */
  releaseLaunch(poolId: string, clientMutationId?: string, now = Date.now()): void {
    const list = this.pruneReservations(poolId, now)
    const kept =
      clientMutationId === undefined
        ? []
        : list.filter((entry) => entry.clientMutationId !== clientMutationId)
    if (kept.length === 0) {
      this.reservations.delete(poolId)
    } else {
      this.reservations.set(poolId, kept)
    }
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
    now = Date.now(),
    options?: {
      liveQuotaMaxAgeMs?: number
      poolConstraint?: AutoEvolvePoolConstraint
      verifyAutoLaunch?: VerifyAutoEvolveLaunch
    }
  ): Record<string, PoolRuntimeSnapshot> {
    const rateLimitState = this.deps.getRateLimitState?.() ?? null
    const piUsageReader = safeGetUsageReader(this.deps.getPiUsageReader)
    const devinUsageReader = safeGetUsageReader(this.deps.getDevinUsageReader)
    const codebuddyUsageReader = safeGetUsageReader(this.deps.getCodebuddyUsageReader)
    const traeUsageReader = safeGetUsageReader(this.deps.getTraeUsageReader)
    const activeTerminals = this.deps.getActiveAgentTerminals?.() ?? []
    const activityEvidence = pools.some((pool) => pool.admission)
      ? this.deps.getPoolActivityEvidence?.(now)
      : undefined

    const terminalCountsByPool = countPoolTerminals(
      activeTerminals,
      candidates,
      this.deps.agentModelResolver
    )
    const snapshots: Record<string, PoolRuntimeSnapshot> = {}

    for (const pool of pools) {
      const cooldown = this.getActiveCooldown(pool.poolId, now)
      const reservations = this.pruneReservations(pool.poolId, now)
      const constraint = options?.poolConstraint
      const inFlightVerification =
        constraint?.poolId === pool.poolId
          ? verifyAutoEvolveInFlight(
              constraint,
              activityEvidence,
              activeTerminals,
              reservations.map((entry) => entry.clientMutationId),
              candidates,
              options?.verifyAutoLaunch,
              this.deps.agentModelResolver
            )
          : undefined
      const autoEvolveInFlight =
        inFlightVerification?.status === 'verified' ? inFlightVerification.launches : undefined
      const autoEvolveInFlightFailure =
        inFlightVerification?.status === 'failed'
          ? {
              reason: inFlightVerification.reason,
              ...(inFlightVerification.detail !== undefined
                ? { detail: inFlightVerification.detail }
                : {})
            }
          : undefined
      const activeInFlight =
        autoEvolveInFlight?.length ??
        (terminalCountsByPool.get(pool.poolId) ?? 0) + reservations.length
      const recentErrorCount = this.errorCounts.get(pool.poolId) ?? 0

      let source: PoolObservationSource = 'cooldown_only'
      let isStale = false
      let observationIsAttributed: boolean | undefined
      let quotaError: string | null = null
      let observedAt = now
      let primaryWindow: PoolWindowObservation | null = null
      let secondaryWindow: PoolWindowObservation | null = null
      let localBudgetUsedPercent: number | null = null
      let localBudgetFreshness: PoolRuntimeSnapshot['localBudgetFreshness'] = undefined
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

        if (providerLimits?.provider === 'antigravity' && providerLimits.status === 'error') {
          quotaError = providerLimits.error
        }
        if (providerLimits) {
          const bound = bindProviderWindows(pool, providerLimits, now)
          source = bound.source
          observedAt = bound.observedAt
          primaryWindow = bound.primary
          secondaryWindow = bound.secondary
          // A live provider sample is first-party attributed by construction;
          // make that explicit instead of relying on an absent field.
          if (bound.source === 'live_quota') {
            observationIsAttributed = true
          }
          isStale =
            bound.source === 'live_quota' &&
            !isProviderSampleFresh(
              providerLimits,
              now,
              options?.liveQuotaMaxAgeMs ?? this.staleThresholdMs
            )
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
          isStale =
            now - observed.observedAt >
            (options?.liveQuotaMaxAgeMs ?? DEFAULT_OBSERVED_WINDOW_STALE_MS)
          // Trusted for rescue priority only when EVERY stored window carries
          // the SAME non-empty PTY source key (ptyId + connection + session);
          // windows scraped from different terminals or sessions can score but
          // never assemble a trusted dual window for P0.
          const presentSources = [
            observed.primaryWindow !== null ? observed.primarySource : undefined,
            observed.secondaryWindow !== null ? observed.secondarySource : undefined
          ].filter((source): source is string => typeof source === 'string' && source !== '')
          const windowCount = [observed.primaryWindow, observed.secondaryWindow].filter(
            (window) => window !== null
          ).length
          observationIsAttributed =
            windowCount > 0 &&
            presentSources.length === windowCount &&
            new Set(presentSources).size === 1
        }
      }

      if (source !== 'live_quota' && pool.softBudget) {
        const reading =
          pool.softBudget.usageProvider === 'pi'
            ? readPiSoftBudgetUsage(pool.softBudget, piUsageReader, now)
            : pool.softBudget.usageProvider === 'devin'
              ? readTokenSoftBudgetUsage(pool.softBudget, devinUsageReader, now)
              : pool.softBudget.usageProvider === 'trae'
                ? readTokenSoftBudgetUsage(pool.softBudget, traeUsageReader, now)
                : readTokenSoftBudgetUsage(pool.softBudget, codebuddyUsageReader, now)
        localBudgetUsedPercent = reading.usedPercent
        localBudgetCostSource = reading.costSource
        localBudgetFreshness = reading.scanFreshness ?? 'unverified'
        source = reading.usedPercent !== null ? 'local_budget' : 'unknown'
      }

      // AE-05: advance the manual-activity state machine only on fresh,
      // available evidence; a missing observation holds via `activity === null`.
      let activityState: PoolActivityState | null = null
      const observed = activityEvidence
        ? (activityEvidence.byPool.get(pool.poolId) ?? {
            evidenceAvailable: !activityEvidence.poolsWithUnattributedRows.has(pool.poolId),
            nonAutoAgentActive: false,
            ptyActivity: []
          })
        : undefined
      if (observed?.evidenceAvailable) {
        const prev = this.activityStates.get(pool.poolId) ?? initialPoolActivityState()
        activityState = advancePoolActivityState(prev, observed, now)
        this.activityStates.set(pool.poolId, activityState)
      }
      const snapshot: PoolRuntimeSnapshot = {
        poolId: pool.poolId,
        observedAt,
        source,
        isStale,
        ...(observationIsAttributed !== undefined ? { observationIsAttributed } : {}),
        ...(quotaError ? { quotaError } : {}),
        primaryWindow,
        secondaryWindow,
        localBudgetUsedPercent,
        ...(localBudgetFreshness !== undefined ? { localBudgetFreshness } : {}),
        ...(localBudgetCostSource !== null ? { localBudgetCostSource } : {}),
        activeInFlight,
        maxConcurrency: pool.maxConcurrency,
        ...(autoEvolveInFlight ? { autoEvolveInFlight } : {}),
        ...(autoEvolveInFlightFailure ? { autoEvolveInFlightFailure } : {}),
        ...(autoEvolveInFlight && pool.admission?.softBudget && localBudgetUsedPercent !== null
          ? {
              localBudgetProjectedUsedPercent:
                localBudgetUsedPercent +
                activeInFlight * pool.admission.softBudget.inFlightTaskPercent
            }
          : {}),
        cooldownUntil: cooldown?.until ?? null,
        cooldownReason: cooldown?.reason ?? null,
        recentErrorCount
      }
      if (pool.admission) {
        snapshot.admission = evaluatePoolAdmission(pool, snapshot, activityState, now)
        if (pool.admission.windows?.length) {
          snapshot.admissionWindows = pool.admission.windows.map((rule) => ({
            windowMinutes: rule.windowMinutes,
            userReservePercent: rule.userReservePercent,
            taskBufferPercent: rule.taskBufferPercent,
            ...(rule.inFlightTaskPercent !== undefined
              ? { inFlightTaskPercent: rule.inFlightTaskPercent }
              : {})
          }))
        }
      }
      snapshots[pool.poolId] = snapshot
    }

    return snapshots
  }
}
