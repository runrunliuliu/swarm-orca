import { randomUUID } from 'node:crypto'
import { rankCandidates } from '../../shared/agent-quota-ranker'
import type {
  AgentQuotaRoutingConfig,
  QuotaRoutingRecommendOptions,
  QuotaRoutingStatus,
  RoutingDecisionSnapshot
} from '../../shared/agent-quota-routing-types'
import { parseDevinUsageOutput } from './devin-usage-banner-parser'
import { ObservedWindowCache, type ObservedWindowUpdate } from './observed-window-cache'
import {
  PoolStateAggregator,
  type PoolStateAggregatorDeps
} from './pool-state-aggregator'
import {
  loadAgentQuotaRoutingConfig,
  resolveAgentQuotaRoutingConfigPath
} from './routing-config'

export type AgentQuotaRoutingServiceDeps = PoolStateAggregatorDeps & {
  userDataDir: string
}

export class AgentQuotaRoutingService {
  private readonly aggregator: PoolStateAggregator
  private readonly windowCache: ObservedWindowCache
  private readonly userDataDir: string
  private cachedConfig: AgentQuotaRoutingConfig | null = null
  private configError: string | null = null
  private configLoaded = false

  constructor(deps: AgentQuotaRoutingServiceDeps) {
    this.userDataDir = deps.userDataDir
    this.windowCache = new ObservedWindowCache(deps.userDataDir)
    this.aggregator = new PoolStateAggregator({
      ...deps,
      getObservedWindow:
        deps.getObservedWindow ??
        ((poolId, now) => this.windowCache.getActiveRecord(poolId, now))
    })
    this.reloadConfig()
  }

  getConfigPath(): string {
    return resolveAgentQuotaRoutingConfigPath(this.userDataDir)
  }

  reloadConfig(): void {
    const previousPools = new Map(
      (this.cachedConfig?.pools ?? []).map((pool) => [pool.poolId, JSON.stringify(pool)])
    )
    const result = loadAgentQuotaRoutingConfig(this.userDataDir)
    if (result.status === 'loaded') {
      const nextPoolIds = new Set(result.config.pools.map((pool) => pool.poolId))
      this.aggregator.prunePools(nextPoolIds)
      for (const pool of result.config.pools) {
        const prevSignature = previousPools.get(pool.poolId)
        if (prevSignature !== undefined && prevSignature !== JSON.stringify(pool)) {
          this.aggregator.clearPoolState(pool.poolId)
        }
      }
      this.cachedConfig = result.config
      this.configLoaded = true
      this.configError = null
      return
    }
    this.aggregator.prunePools(new Set())
    this.cachedConfig = null
    this.configLoaded = false
    this.configError = result.error
  }

  recommend(options: QuotaRoutingRecommendOptions = {}, now = Date.now()): RoutingDecisionSnapshot {
    const config = this.cachedConfig
    if (!config) {
      return rankCandidates({
        pools: [],
        candidates: [],
        poolSnapshots: {},
        taskTier: options.taskTier,
        requiredCapabilities: options.requiredCapabilities,
        mode: options.mode ?? 'advisory',
        allowUnknownInAuto: options.allowUnknownInAuto,
        now,
        decisionId: `dec_${randomUUID()}`
      })
    }

    const snapshots = this.aggregator.collectSnapshots(config.pools, config.candidates, now)
    return rankCandidates({
      pools: config.pools,
      candidates: config.candidates,
      poolSnapshots: snapshots,
      taskTier: options.taskTier,
      requiredCapabilities: options.requiredCapabilities,
      mode: options.mode ?? 'advisory',
      allowUnknownInAuto: options.allowUnknownInAuto,
      now,
      decisionId: `dec_${randomUUID()}`
    })
  }

  getStatus(now = Date.now()): QuotaRoutingStatus {
    const config = this.cachedConfig
    if (!config) {
      return {
        configPath: this.getConfigPath(),
        configLoaded: this.configLoaded,
        configError: this.configError,
        poolCount: 0,
        candidateCount: 0,
        pools: []
      }
    }

    const snapshots = this.aggregator.collectSnapshots(config.pools, config.candidates, now)
    return {
      configPath: this.getConfigPath(),
      configLoaded: true,
      configError: null,
      poolCount: config.pools.length,
      candidateCount: config.candidates.length,
      pools: config.pools.map((pool) => ({
        config: pool,
        snapshot: snapshots[pool.poolId]
      }))
    }
  }

  setPoolCooldown(poolId: string, durationSec?: number, reason = 'manual', now = Date.now()): boolean {
    const pool = this.cachedConfig?.pools.find((entry) => entry.poolId === poolId)
    if (!pool) {
      return false
    }
    const effectiveSec = durationSec ?? pool.defaultCooldownSec
    this.aggregator.setCooldown(poolId, effectiveSec, reason, now)
    return true
  }

  clearPoolCooldown(poolId: string): boolean {
    return this.aggregator.clearCooldown(poolId)
  }

  reserveLaunch(poolId: string, now = Date.now()): void {
    this.aggregator.reserveLaunch(poolId, now)
  }

  recordPoolError(poolId: string): number {
    return this.aggregator.recordError(poolId)
  }

  clearPoolErrors(poolId: string): void {
    this.aggregator.clearErrors(poolId)
  }

  recordObservedWindow(poolId: string, update: ObservedWindowUpdate, now = Date.now()): boolean {
    const pool = this.cachedConfig?.pools.find((entry) => entry.poolId === poolId)
    if (!pool) {
      return false
    }
    this.windowCache.record(poolId, update, now)
    return true
  }

  /** Passively captures Devin quota banners/usage panels from existing PTY output (zero polling). */
  ingestTerminalOutput(chunk: string, now = Date.now()): boolean {
    if (!this.cachedConfig || !chunk.includes('resets in')) {
      return false
    }
    const parsed = parseDevinUsageOutput(chunk, now)
    if (!parsed) {
      return false
    }
    const devinPoolIds = new Set(
      this.cachedConfig.candidates
        .filter((candidate) => candidate.enabled && candidate.agent === 'devin')
        .map((candidate) => candidate.poolId)
    )
    let recorded = false
    for (const pool of this.cachedConfig.pools) {
      if (pool.kind === 'window' && devinPoolIds.has(pool.poolId)) {
        this.windowCache.record(pool.poolId, parsed, now)
        recorded = true
      }
    }
    return recorded
  }
}

let installedService: AgentQuotaRoutingService | null = null

export function installAgentQuotaRoutingService(
  service: AgentQuotaRoutingService | null
): AgentQuotaRoutingService | null {
  installedService = service
  return installedService
}

export function getInstalledAgentQuotaRoutingService(): AgentQuotaRoutingService | null {
  return installedService
}
