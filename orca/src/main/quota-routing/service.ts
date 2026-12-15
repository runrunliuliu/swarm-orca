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
import type { DefaultLaunchIdentity } from './default-launch-path'
import { AutoEvolveLaunches } from './auto-evolve-launches'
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
  /** Independent host evidence for the default or a requested named profile. */
  readDefaultLaunchIdentity?: (agent: string, profile?: string) => DefaultLaunchIdentity | null
  /** AE-02 post-launch: the host's own status row for a terminal handle —
   *  the reported agent/model, never client-supplied claims. */
  findAgentStatusRow?: (
    terminalHandle: string
  ) => { agent: string | null; model: string | null } | null
  /** Resolves the agent a live PTY is running from spawn-time pane evidence
   *  (ptyId → paneKey → hook status row), never from terminal text. */
  getPtyAgentTerminal?: (ptyId: string) => ActiveAgentTerminal | null
}

export const RESIZE_INGEST_SUPPRESSION_MS = 1_500
const MAX_TRACKED_RESIZES = 256

export class AgentQuotaRoutingService {
  private readonly aggregator: PoolStateAggregator
  private readonly windowCache: ObservedWindowCache
  private readonly usageTracker = new DevinUsageStreamTracker()
  private readonly recentResizeAtByPty = new Map<string, number>()
  private readonly userDataDir: string
  private readonly getActiveAgentTerminals: PoolStateAggregatorDeps['getActiveAgentTerminals']
  private readonly getPtyAgentTerminal: AgentQuotaRoutingServiceDeps['getPtyAgentTerminal']
  private readonly modelResolver: AgentModelResolver | undefined
  private cachedConfig: AgentQuotaRoutingConfig | null = null
  private configError: string | null = null
  private configLoaded = false
  readonly autoEvolve: AutoEvolveLaunches
  constructor(deps: AgentQuotaRoutingServiceDeps) {
    this.userDataDir = deps.userDataDir
    this.getActiveAgentTerminals = deps.getActiveAgentTerminals
    this.getPtyAgentTerminal = deps.getPtyAgentTerminal
    this.modelResolver = deps.agentModelResolver
    this.autoEvolve = new AutoEvolveLaunches(
      () => this.cachedConfig,
      (id) => this.aggregator.recordError(id),
      deps.readDefaultLaunchIdentity,
      deps.findAgentStatusRow
    )
    this.windowCache = new ObservedWindowCache(deps.userDataDir)
    this.aggregator = new PoolStateAggregator({
      ...deps,
      getObservedWindow:
        deps.getObservedWindow ?? ((poolId, now) => this.windowCache.getActiveRecord(poolId, now))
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
    await this.prepareActiveTerminals()
    return this.rankPrepared(options, now)
  }

  private rankPrepared(
    options: QuotaRoutingRecommendOptions,
    now: number
  ): RoutingDecisionSnapshot {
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
    const mode = options.mode ?? 'advisory'
    const decision = rankCandidates({
      pools: config.pools,
      candidates: config.candidates,
      poolSnapshots: snapshots,
      taskTier: options.taskTier,
      requiredCapabilities: options.requiredCapabilities,
      mode,
      allowUnknownInAuto: options.allowUnknownInAuto,
      ...(mode === 'auto'
        ? {
            launchGateSkipReasons: this.autoEvolve.launchGateSkipReasons(options.autoEvolveCandidate)
          }
        : {}),
      now,
      decisionId: `dec_${randomUUID()}`
    })
    this.autoEvolve.bind(options, decision, now)
    return decision
  }

  async takeAutoEvolveRecommendation(clientMutationId: string | undefined, now = Date.now()) {
    const entry = this.autoEvolve.take(clientMutationId, now)
    if (!entry) {
      return null
    }
    await this.prepareActiveTerminals()
    // No await between the final quota check and reservation: concurrent creates share headroom.
    this.reloadConfig()
    const decision = this.rankPrepared({ mode: 'auto', autoEvolveCandidate: entry.explicit }, now)
    const current = decision.rankedCandidates.find((row) => row.candidateId === entry.candidateId)
    if (
      !current?.eligible ||
      current.agent !== entry.agent ||
      current.profile !== entry.profile ||
      current.modelId !== entry.modelId ||
      current.poolId !== entry.poolId
    ) {
      return null
    }
    this.reserveLaunch(entry.poolId, now)
    return entry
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

  setPoolCooldown(
    poolId: string,
    durationSec?: number,
    reason = 'manual',
    now = Date.now()
  ): boolean {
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

  /** Notes a PTY resize so immediate SIGWINCH TUI repaints of historical
   *  scrollback (including stale `/usage` panels) are not re-parsed as fresh
   *  quota observations with `Date.now()` timestamps. */
  noteTerminalResize(ptyId: string, now = Date.now()): void {
    this.recentResizeAtByPty.delete(ptyId)
    this.recentResizeAtByPty.set(ptyId, now)
    while (this.recentResizeAtByPty.size > MAX_TRACKED_RESIZES) {
      const oldest = this.recentResizeAtByPty.keys().next().value
      if (oldest === undefined) {
        break
      }
      this.recentResizeAtByPty.delete(oldest)
    }
    this.usageTracker.clearPending(ptyId)
  }

  /** Passively captures Devin quota banners/usage panels from existing PTY output (zero polling).
   *  `ptyId` carries the spawn-time pane evidence: only a verified live Devin PTY
   *  (never a shell, another agent, or a `restoredUnconfirmed` terminal restored
   *  across an Orca restart) may write observations. When its model resolves to a
   *  window pool, windows are tagged with ptyId + connection + provider session so
   *  only ONE verified session can satisfy rescue priority (P0); verified Devin
   *  PTYs whose pool cannot be resolved still inform scoring without reaching P0. */
  ingestTerminalOutput(ptyId: string, chunk: string, now = Date.now()): boolean {
    const config = this.cachedConfig
    if (!config || !this.getPtyAgentTerminal) {
      return false
    }
    const resizedAt = this.recentResizeAtByPty.get(ptyId)
    if (resizedAt !== undefined) {
      if (now >= resizedAt && now - resizedAt < RESIZE_INGEST_SUPPRESSION_MS) {
        return false
      }
      this.recentResizeAtByPty.delete(ptyId)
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
    const resolved = this.getPtyAgentTerminal(ptyId)
    if (resolved !== null && resolved.agent === 'devin' && resolved.restoredUnconfirmed !== true) {
      terminal = resolved
      sessionId =
        typeof resolved.providerSessionId === 'string' && resolved.providerSessionId !== ''
          ? resolved.providerSessionId
          : null
    }
    this.usageTracker.noteIdentity(
      ptyId,
      terminal === null
        ? null
        : JSON.stringify([terminal.connectionId ?? null, sessionId ?? 'pre-prompt'])
    )
    if (terminal === null) {
      return false
    }

    const hit = this.usageTracker.push(ptyId, chunk, now)
    if (!hit) {
      return false
    }
    const update: ObservedWindowUpdate = {
      ...(hit.primaryWindow ? { primaryWindow: hit.primaryWindow } : {}),
      ...(hit.secondaryWindow ? { secondaryWindow: hit.secondaryWindow } : {})
    }

    if (sessionId !== null) {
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

    // Verified live Devin PTYs whose current model does not map to a window pool
    // (e.g. a free-model session running `/usage`, or a cold model cache) still
    // update Devin window pools as an unattributed scoring signal, never P0.
    const devinPoolIds = new Set(
      config.candidates
        .filter((candidate) => candidate.enabled && candidate.agent === 'devin')
        .map((candidate) => candidate.poolId)
    )
    let recorded = false
    for (const candidatePool of config.pools) {
      if (candidatePool.kind === 'window' && devinPoolIds.has(candidatePool.poolId)) {
        this.windowCache.record(candidatePool.poolId, update, now)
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
