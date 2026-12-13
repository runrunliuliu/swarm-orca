import { randomUUID } from 'node:crypto'
import { rankCandidates } from '../../shared/agent-quota-ranker'
import type {
  AgentCandidateConfig,
  AgentQuotaRoutingConfig,
  QuotaRoutingCandidatesResult,
  QuotaRoutingRecommendOptions,
  QuotaRoutingStatus,
  RoutingDecisionSnapshot
} from '../../shared/agent-quota-routing-types'
import { DevinUsageStreamTracker, chunkMayCarryQuota } from './devin-usage-stream'
import type { AgentModelResolver } from './agent-model-resolver'
import { ObservedWindowCache, type ObservedWindowUpdate } from './observed-window-cache'
import {
  PoolStateAggregator,
  type ActiveAgentTerminal,
  type PoolStateAggregatorDeps
} from './pool-state-aggregator'
import { resolvePoolIdForTerminal } from './pool-terminal-attribution'
import {
  AGENT_QUOTA_ROUTING_CONFIG_FILENAME,
  loadAgentQuotaRoutingConfig,
  resolveAgentQuotaRoutingConfigPath
} from './routing-config'

export type AgentQuotaRoutingServiceDeps = Omit<PoolStateAggregatorDeps, 'agentModelResolver'> & {
  userDataDir: string
  agentModelResolver?: AgentModelResolver
  /** Resolves the agent a live PTY is running from spawn-time pane evidence
   *  (ptyId → paneKey → hook status row), never from terminal text. */
  getPtyAgentTerminal?: (ptyId: string) => ActiveAgentTerminal | null
}

export class AgentQuotaRoutingService {
  private readonly aggregator: PoolStateAggregator
  private readonly windowCache: ObservedWindowCache
  private readonly usageTracker = new DevinUsageStreamTracker()
  private readonly userDataDir: string
  private readonly getActiveAgentTerminals: PoolStateAggregatorDeps['getActiveAgentTerminals']
  private readonly getPtyAgentTerminal: AgentQuotaRoutingServiceDeps['getPtyAgentTerminal']
  private readonly modelResolver: AgentModelResolver | undefined
  private cachedConfig: AgentQuotaRoutingConfig | null = null
  private configError: string | null = null
  private configLoaded = false

  constructor(deps: AgentQuotaRoutingServiceDeps) {
    this.userDataDir = deps.userDataDir
    this.getActiveAgentTerminals = deps.getActiveAgentTerminals
    this.getPtyAgentTerminal = deps.getPtyAgentTerminal
    this.modelResolver = deps.agentModelResolver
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

  /**
   * The loaded config's candidates, synchronously and without triggering any
   * refresh or probe. Read-only attribution (e.g. usage stats joining observed
   * models to pools) uses this; routing decisions still go through `recommend`.
   */
  getCandidates(): readonly AgentCandidateConfig[] {
    return this.cachedConfig?.candidates ?? []
  }

  /**
   * Read-only variant→family lookup for usage attribution (issue #290). Only
   * Devin has a resolver today; other agents and cold caches return null, in
   * which case attribution falls back to the recorded id alone.
   */
  resolveUsageModelFamily(agent: string, model: string): string | null {
    if (agent !== 'devin' || !this.modelResolver) {
      return null
    }
    return this.modelResolver.resolveModelFamily(model)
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

  /** Cold-cache correctness: a status/recommend read awaits one bounded,
   *  merged refresh of the Devin model caches before snapshots are collected,
   *  so the first page open already sees nonzero in-flight counts. */
  private async prepareActiveTerminals(): Promise<void> {
    if (!this.modelResolver || !this.getActiveAgentTerminals) {
      return
    }
    const terminals = this.getActiveAgentTerminals()
    if (terminals.length === 0) {
      return
    }
    await this.modelResolver.prepare(terminals, this.cachedConfig?.candidates ?? [])
  }

  async recommend(
    options: QuotaRoutingRecommendOptions = {},
    now = Date.now()
  ): Promise<RoutingDecisionSnapshot> {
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

    await this.prepareActiveTerminals()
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

  /** Read-only projection of the validated cached config for the delivery
   *  dialog (issue #289): synchronous, no terminal prep, no usage collection,
   *  no config regeneration, and no paths/pools/secrets — only the
   *  launch-relevant candidate fields in config order. */
  listCandidates(): QuotaRoutingCandidatesResult {
    const config = this.cachedConfig
    if (config) {
      return {
        status: 'loaded',
        candidates: config.candidates.map((candidate) => ({
          candidateId: candidate.candidateId,
          agent: candidate.agent,
          profile: candidate.profile,
          ...(candidate.modelId !== undefined ? { modelId: candidate.modelId } : {}),
          enabled: candidate.enabled
        }))
      }
    }
    if (this.configError !== null) {
      return {
        status: 'invalid',
        // Load/validation messages can embed the config path; strip every
        // local path before the reason crosses IPC or RPC.
        error: this.configError
          .split(this.getConfigPath())
          .join(AGENT_QUOTA_ROUTING_CONFIG_FILENAME)
          .split(this.userDataDir)
          .join('~'),
        candidates: []
      }
    }
    return { status: 'missing', candidates: [] }
  }

  async getStatus(now = Date.now()): Promise<QuotaRoutingStatus> {
    const config = this.cachedConfig
    if (!config) {
      return {
        configPath: this.getConfigPath(),
        configLoaded: this.configLoaded,
        configError: this.configError,
        poolCount: 0,
        candidateCount: 0,
        pools: [],
        candidates: []
      }
    }

    await this.prepareActiveTerminals()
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
      })),
      candidates: config.candidates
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

  /** Passively captures Devin quota banners/usage panels from existing PTY output (zero polling).
   *  `ptyId` carries the spawn-time pane evidence: a verified Devin PTY records
   *  attributed windows into exactly its resolved pool under a source key of
   *  ptyId + connection + provider session, so only windows observed from ONE
   *  verified session can ever satisfy rescue priority. Anything else stays
   *  unattributed and can score but never reach P0. */
  ingestTerminalOutput(ptyId: string, chunk: string, now = Date.now()): boolean {
    const config = this.cachedConfig
    if (!config) {
      return false
    }
    // Bind the verified identity (connection + provider session) BEFORE the
    // chunk is fed once this PTY shows quota-looking bytes, so unknown→verified,
    // verified→unknown and connection/session transitions drop the buffered
    // tail instead of gluing fragments across identities. Quota-irrelevant
    // chunks on untracked PTYs skip the pane lookup entirely.
    const needsIdentity =
      this.usageTracker.isTracking(ptyId) || chunkMayCarryQuota(chunk)
    if (!needsIdentity) {
      return false
    }
    let terminal: ActiveAgentTerminal | null = null
    let sessionId: string | null = null
    if (this.getPtyAgentTerminal) {
      const resolved = this.getPtyAgentTerminal(ptyId)
      if (
        resolved !== null &&
        resolved.agent === 'devin' &&
        resolved.restoredUnconfirmed !== true &&
        typeof resolved.providerSessionId === 'string' &&
        resolved.providerSessionId !== ''
      ) {
        terminal = resolved
        sessionId = resolved.providerSessionId
      }
      this.usageTracker.noteIdentity(
        ptyId,
        sessionId === null ? null : JSON.stringify([terminal?.connectionId ?? null, sessionId])
      )
    }

    const hit = this.usageTracker.push(ptyId, chunk, now)
    if (!hit) {
      return false
    }
    const update: ObservedWindowUpdate = {
      ...(hit.primaryWindow ? { primaryWindow: hit.primaryWindow } : {}),
      ...(hit.secondaryWindow ? { secondaryWindow: hit.secondaryWindow } : {})
    }

    if (terminal !== null && sessionId !== null) {
      const poolId = resolvePoolIdForTerminal(terminal, config.candidates, this.modelResolver)
      const pool = poolId ? config.pools.find((entry) => entry.poolId === poolId) : undefined
      if (pool?.kind === 'window') {
        const sourceKey = JSON.stringify([
          terminal.connectionId ?? null,
          ptyId,
          sessionId
        ])
        this.windowCache.record(pool.poolId, update, now, sourceKey)
        return true
      }
    }

    // Unverified PTYs and Devin terminals whose pool cannot be resolved keep
    // the legacy unattributed broadcast: scoring signal only, never P0.
    const devinPoolIds = new Set(
      config.candidates
        .filter((candidate) => candidate.enabled && candidate.agent === 'devin')
        .map((candidate) => candidate.poolId)
    )
    let recorded = false
    for (const pool of config.pools) {
      if (pool.kind === 'window' && devinPoolIds.has(pool.poolId)) {
        this.windowCache.record(pool.poolId, update, now)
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
