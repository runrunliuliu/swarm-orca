import type { AgentHookInstallStatus } from '../../shared/agent-hook-types'
import { randomUUID } from 'node:crypto'
import { rankCandidates } from '../../shared/agent-quota-ranker'
import type {
  AgentCandidateConfig,
  AgentQuotaRoutingConfig,
  PoolManualActivityPolicy,
  PoolRuntimeSnapshot,
  QuotaRoutingCandidatesResult,
  QuotaRoutingRecommendOptions,
  QuotaRoutingStatus,
  RoutingDecisionSnapshot
} from '../../shared/agent-quota-routing-types'
import type { DevinObservedWindows } from './devin-usage-banner-parser'
import type { AgentModelResolver, LaunchWindow } from './agent-model-resolver'
import type { DefaultLaunchIdentity } from './default-launch-path'
import { AutoEvolveLaunches, type AgentStatusRowMatch } from './auto-evolve-launches'
import { readCodebuddySessionModel } from '../codebuddy-usage/codebuddy-session-model'
import { readAntigravitySessionModel } from '../antigravity-usage/antigravity-session-model'
import { readTraeSessionModel } from '../trae-usage/trae-session-model'
import type { AntigravityModelCatalog } from './antigravity-model-catalog'
import { ObservedWindowCache, type ObservedWindowUpdate } from './observed-window-cache'
import type { PiUsageCacheReader, TokenUsageCacheReader } from './pi-soft-budget'
import { PoolStateAggregator, type PoolStateAggregatorDeps } from './pool-state-aggregator'
import {
  AGENT_QUOTA_ROUTING_CONFIG_FILENAME,
  loadAgentQuotaRoutingConfig,
  resolveAgentQuotaRoutingConfigPath,
  updatePoolManualActivityPolicy,
  updatePoolOffPeakOnly
} from './routing-config'

export type AgentQuotaRoutingServiceDeps = Omit<PoolStateAggregatorDeps, 'agentModelResolver'> & {
  userDataDir: string
  readTraeHookStatus?: () =>
    | (Pick<AgentHookInstallStatus, 'state' | 'managedHooksPresent'> & {
        agent: string
      })
    | null
  agentModelResolver?: AgentModelResolver
  /** Online rows (every state, including `done`) whose models feed
   *  pool-activity attribution — wider than `getActiveAgentTerminals`, which
   *  counts in-flight only. Absent falls back to `getActiveAgentTerminals`. */
  getModelResolverTerminals?: PoolStateAggregatorDeps['getActiveAgentTerminals']
  /** Independent host evidence for the default or a requested named profile.
   *  The third argument is the warmed `agy models` catalog snapshot, only
   *  meaningful for antigravity. */
  readDefaultLaunchIdentity?: (
    agent: string,
    profile?: string,
    antigravityCatalog?: AntigravityModelCatalog | null
  ) => DefaultLaunchIdentity | null
  /** AE-02 post-launch: the host's own status row for a terminal handle —
   *  the reported agent/model plus provider-session join keys, never
   *  client-supplied claims. */
  findAgentStatusRow?: (terminalHandle: string) => AgentStatusRowMatch | null
  /** Active Devin quota probe (issue #310): a hidden PTY `devin` session that
   *  answers `/usage`. Absent disables probing entirely. */
  probeDevinQuotaWindows?: (signal: AbortSignal) => Promise<DevinObservedWindows | null>
  /** Minimum spacing between probe runs; also the staleness horizon that lets
   *  a routing read kick an on-demand probe. */
  devinQuotaProbeIntervalMs?: number
  /** Auto-admission live-quota refresh (issue #376): the host's bounded,
   *  non-forced provider rate-limit fetch. Absent means provider samples
   *  cannot be refreshed (e.g. orcad). */
  refreshRateLimits?: () => Promise<void>
  /** Bounded `agy models` catalog cache (issue #324): warmed only while
   *  enabled antigravity candidates exist; absent leaves every antigravity
   *  launch identity fail-closed. */
  antigravityCatalog?: {
    prepare(): Promise<void>
    getCatalog(): AntigravityModelCatalog | null
  }
}

export const DEVIN_QUOTA_PROBE_INTERVAL_MS = 20 * 60 * 1000
// First-party probe evidence: one hidden `devin` session per run, so both
// slots share this key and the pair counts as one attributed observation.
// Only valid when exactly one Devin window pool exists: the hidden CLI
// measures the default account, so with several window pools the account
// mapping is ambiguous and the evidence stays unattributed.
const DEVIN_QUOTA_PROBE_SOURCE = 'devin-quota-prober'

// Auto admission (issue #376): plan.py rejects pool snapshots older than its
// 5-minute maxSnapshotAgeMs, so the host refreshes live-quota sources once an
// observation crosses this bound — deliberately below that gate.
export const AUTO_LIVE_QUOTA_MAX_SNAPSHOT_AGE_MS = 4 * 60_000
const AUTO_LIVE_QUOTA_REFRESH_TIMEOUT_MS = 30_000
const AUTO_LIVE_QUOTA_REFRESH_MIN_INTERVAL_MS = 60_000
const AUTO_LIVE_QUOTA_REFRESH_FAILURE_BACKOFF_MS = 5 * 60_000

type SoftBudgetUsageProvider = 'pi' | 'devin' | 'codebuddy' | 'trae'

function isAutoFreshSnapshot(snapshot: PoolRuntimeSnapshot | undefined): boolean {
  return snapshot?.source === 'live_quota' && !snapshot.isStale
}

function isFreshSoftBudgetSnapshot(snapshot: PoolRuntimeSnapshot | undefined): boolean {
  return snapshot?.source === 'local_budget' && snapshot.localBudgetFreshness === 'fresh'
}

export class AgentQuotaRoutingService {
  private readonly aggregator: PoolStateAggregator
  private readonly windowCache: ObservedWindowCache
  private devinProbeTimer: ReturnType<typeof setInterval> | null = null
  private devinProbeInFlight: Promise<boolean> | null = null
  private devinProbeAbort: AbortController | null = null
  private lastDevinProbeAt = 0
  private readonly devinProbeIntervalMs: number
  private readonly probeDevinQuotaWindows:
    | ((signal: AbortSignal) => Promise<DevinObservedWindows | null>)
    | undefined
  private readonly refreshRateLimits: AgentQuotaRoutingServiceDeps['refreshRateLimits']
  private liveQuotaRefreshInFlight: Promise<void> | null = null
  private lastProviderRefreshAt = 0
  private lastProviderRefreshFailedAt = 0
  private lastDevinAutoRefreshAt = 0
  private lastDevinAutoRefreshFailedAt = 0
  private softBudgetRefreshInFlight: Promise<void> | null = null
  private readonly lastSoftBudgetRefreshAt = new Map<SoftBudgetUsageProvider, number>()
  private readonly lastSoftBudgetRefreshFailedAt = new Map<SoftBudgetUsageProvider, number>()
  private readonly getPiUsageReader: PoolStateAggregatorDeps['getPiUsageReader']
  private readonly getDevinUsageReader: PoolStateAggregatorDeps['getDevinUsageReader']
  private readonly getCodebuddyUsageReader: PoolStateAggregatorDeps['getCodebuddyUsageReader']
  private readonly getTraeUsageReader: PoolStateAggregatorDeps['getTraeUsageReader']
  private readonly userDataDir: string
  private readonly getActiveAgentTerminals: PoolStateAggregatorDeps['getActiveAgentTerminals']
  private readonly getModelResolverTerminals:
    | PoolStateAggregatorDeps['getActiveAgentTerminals']
    | undefined
  private readonly modelResolver: AgentModelResolver | undefined
  private readonly antigravityCatalogResolver:
    | AgentQuotaRoutingServiceDeps['antigravityCatalog']
    | undefined
  private readonly findAgentStatusRow: AgentQuotaRoutingServiceDeps['findAgentStatusRow']
  private cachedConfig: AgentQuotaRoutingConfig | null = null
  private configError: string | null = null
  private configLoaded = false
  private readonly readTraeHookStatus: AgentQuotaRoutingServiceDeps['readTraeHookStatus']
  readonly autoEvolve: AutoEvolveLaunches
  constructor(deps: AgentQuotaRoutingServiceDeps) {
    this.userDataDir = deps.userDataDir
    this.readTraeHookStatus = deps.readTraeHookStatus
    this.getActiveAgentTerminals = deps.getActiveAgentTerminals
    this.getModelResolverTerminals = deps.getModelResolverTerminals
    this.modelResolver = deps.agentModelResolver
    this.findAgentStatusRow = deps.findAgentStatusRow
    this.probeDevinQuotaWindows = deps.probeDevinQuotaWindows
    this.refreshRateLimits = deps.refreshRateLimits
    this.getPiUsageReader = deps.getPiUsageReader
    this.getDevinUsageReader = deps.getDevinUsageReader
    this.getCodebuddyUsageReader = deps.getCodebuddyUsageReader
    this.getTraeUsageReader = deps.getTraeUsageReader
    this.devinProbeIntervalMs = deps.devinQuotaProbeIntervalMs ?? DEVIN_QUOTA_PROBE_INTERVAL_MS
    this.antigravityCatalogResolver = deps.antigravityCatalog
    this.autoEvolve = new AutoEvolveLaunches(
      () => this.cachedConfig,
      (id) => this.aggregator.recordError(id),
      deps.readDefaultLaunchIdentity,
      deps.findAgentStatusRow,
      (agent, row) => this.resolveLaunchedModel(agent, row),
      () => this.antigravityCatalogResolver?.getCatalog() ?? null,
      (agent, window) => this.resolveLaunchedSessionModel(agent, window)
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

  /** Use observed session evidence only. Missing evidence keeps the launch pending. */
  private resolveLaunchedModel(agent: string, row: AgentStatusRowMatch): string | null {
    if ((agent === 'devin' || agent === 'pi') && this.modelResolver) {
      return this.modelResolver.resolveTerminalModel({ ...row, agent, profile: null })
    }
    if (agent === 'codebuddy' && row.providerSessionId) {
      return readCodebuddySessionModel(row.providerSessionId)
    }
    if (agent === 'antigravity' && row.providerSessionId) {
      return readAntigravitySessionModel(row.providerSessionId)
    }
    if (agent === 'trae' && row.providerSessionId) {
      return readTraeSessionModel(row.providerSessionId)
    }
    return null
  }

  /** A launch that produced no hook row is joined through its own workspace and
   *  start window instead (issue #857); only Devin leaves that evidence. */
  private resolveLaunchedSessionModel(agent: string, window: LaunchWindow): string | null {
    if (agent !== 'devin' || !this.modelResolver) {
      return null
    }
    return this.modelResolver.resolveLaunchSessionModel?.(window) ?? null
  }

  /** Bounded async preparation before the synchronous launch-outcome check:
   *  Devin's sessions.db index and variant catalog are warmed only when a
   *  pending auto launch actually needs them; an antigravity pending launch
   *  warms the `agy models` catalog its explicit identity re-check reads. */
  async prepareAutoEvolveLaunchOutcome(terminalHandle: string): Promise<void> {
    const pending = this.autoEvolve.peekPendingLaunch(terminalHandle)
    if (!pending) {
      return
    }
    if (pending.agent === 'antigravity') {
      await this.antigravityCatalogResolver?.prepare()
      return
    }
    if ((pending.agent !== 'devin' && pending.agent !== 'pi') || !this.modelResolver) {
      return
    }
    const row = this.findAgentStatusRow?.(terminalHandle) ?? null
    if (!row) {
      // No hook row at all: the workspace + start-window join is the only
      // evidence left, so warm the session index it reads (issue #857).
      if (pending.agent === 'devin' && pending.workingDirectory) {
        await this.modelResolver.prepareLaunchWindow?.({
          workingDirectory: pending.workingDirectory,
          notBeforeMs: pending.at,
          nowMs: Date.now()
        })
      }
      return
    }
    if (!row.providerSessionId || row.model) {
      return
    }
    await this.modelResolver.prepare(
      [{ ...row, agent: pending.agent, profile: null }],
      this.cachedConfig?.candidates ?? []
    )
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

  /** Warm the `agy models` catalog only while an enabled antigravity
   *  candidate exists — the launch gate reads it synchronously afterwards. */
  private async prepareAntigravityCatalog(): Promise<void> {
    if (!this.antigravityCatalogResolver) {
      return
    }
    if (
      !(this.cachedConfig?.candidates ?? []).some(
        (candidate) => candidate.enabled && candidate.agent === 'antigravity'
      )
    ) {
      return
    }
    await this.antigravityCatalogResolver.prepare()
  }

  /** Cold-cache correctness: a status/recommend read awaits one bounded,
   *  merged refresh of the Devin model caches before snapshots are collected,
   *  so the first page open already sees nonzero in-flight counts. The wider
   *  `getModelResolverTerminals` feed matters when every Devin terminal is
   *  idle `done`: in-flight counting sees none, but activity evidence still
   *  needs their models resolved or every devin pool stays unattributed. */
  private async prepareActiveTerminals(): Promise<void> {
    if (!this.modelResolver) {
      return
    }
    const terminals = this.getModelResolverTerminals?.() ?? this.getActiveAgentTerminals?.() ?? []
    if (terminals.length === 0) {
      return
    }
    await this.modelResolver.prepare(terminals, this.cachedConfig?.candidates ?? [])
  }

  async recommend(
    options: QuotaRoutingRecommendOptions = {},
    now?: number
  ): Promise<RoutingDecisionSnapshot> {
    const startNow = now ?? Date.now()
    this.kickDevinQuotaProbe(startNow)
    await this.prepareActiveTerminals()
    await this.prepareAntigravityCatalog()
    if ((options.mode ?? 'advisory') === 'auto') {
      await Promise.all([
        this.refreshStaleLiveQuotaPools(startNow),
        this.refreshStaleSoftBudgetPools(startNow)
      ])
    }
    // An implicit clock must not rank against the pre-refresh instant: the
    // awaited refreshes can land observations newer than startNow (#406).
    return this.rankPrepared(options, now ?? Date.now())
  }

  private traeHookGate() {
    try {
      const status = this.readTraeHookStatus?.()
      if (status?.agent === 'trae') {
        if (status.state === 'installed' && status.managedHooksPresent === true) {
          return null
        }
        if (status.state === 'not_installed') {
          return 'trae_hook_missing'
        }
      }
    } catch {
      // A failed host read must not block unrelated candidates.
    }
    return 'trae_hook_unverified'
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

    const mode = options.mode ?? 'advisory'
    const constraint = mode === 'auto' ? options.autoEvolvePoolConstraint : undefined
    const snapshots = this.aggregator.collectSnapshots(config.pools, config.candidates, now, {
      liveQuotaMaxAgeMs: mode === 'auto' ? AUTO_LIVE_QUOTA_MAX_SNAPSHOT_AGE_MS : undefined,
      poolConstraint: constraint,
      verifyAutoLaunch: (poolId, binding) => this.autoEvolve.matchesVerifiedLaunch(poolId, binding)
    })
    const launchGates = new Map(
      mode === 'auto'
        ? this.autoEvolve.launchGateSkipReasons(options.autoEvolveCandidate)
        : undefined
    )
    // One fresh host read per auto decision, including the final pre-reservation recheck.
    let traeHookReady: boolean | undefined
    if (mode === 'auto' && config.candidates.some((row) => row.agent === 'trae')) {
      const reason = this.traeHookGate()
      traeHookReady = reason === null
      if (reason) {
        for (const row of config.candidates) {
          if (row.agent === 'trae') {
            launchGates.set(row.candidateId, reason)
          }
        }
      }
    }
    if (constraint) {
      for (const candidate of config.candidates) {
        if (candidate.poolId !== constraint.poolId) {
          launchGates.set(candidate.candidateId, 'auto_evolve_pool_excluded')
        } else if (!snapshots[constraint.poolId]?.autoEvolveInFlight) {
          launchGates.set(candidate.candidateId, 'auto_evolve_in_flight_unverified')
        }
      }
    }
    const decision = rankCandidates({
      pools: config.pools,
      candidates: config.candidates,
      poolSnapshots: snapshots,
      taskTier: options.taskTier,
      requiredCapabilities: options.requiredCapabilities,
      mode,
      allowUnknownInAuto: options.allowUnknownInAuto,
      activitySchedule: config.activitySchedule,
      ...(mode === 'auto' ? { launchGateSkipReasons: launchGates } : {}),
      now,
      decisionId: `dec_${randomUUID()}`
    })
    if (traeHookReady !== undefined) {
      decision.traeHookReady = traeHookReady
    }
    this.autoEvolve.bind(options, decision, now)
    return decision
  }

  async takeAutoEvolveRecommendation(clientMutationId: string | undefined, now?: number) {
    const entry = this.autoEvolve.take(clientMutationId, now ?? Date.now())
    if (!entry) {
      return null
    }
    await this.prepareActiveTerminals()
    await this.prepareAntigravityCatalog()
    // No await between the final quota check and reservation: concurrent creates share headroom.
    this.reloadConfig()
    const decisionNow = now ?? Date.now()
    const decision = this.rankPrepared(
      {
        mode: 'auto',
        autoEvolveCandidate: entry.explicit,
        autoEvolvePoolConstraint: entry.poolConstraint,
        taskTier: entry.taskTier,
        requiredCapabilities: entry.requiredCapabilities
      },
      decisionNow
    )
    const current = decision.rankedCandidates.find((row) => row.candidateId === entry.candidateId)
    if (
      !current?.eligible ||
      (entry.poolConstraint && decision.selectedCandidateId !== entry.candidateId) ||
      current.agent !== entry.agent ||
      current.profile !== entry.profile ||
      current.modelId !== entry.modelId ||
      current.poolId !== entry.poolId
    ) {
      return null
    }
    this.aggregator.reserveLaunch(entry.poolId, decisionNow, entry.clientMutationId)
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

    this.kickDevinQuotaProbe(now)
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

  /** Persist `admission.manualActivityPolicy` for one pool (issue #596) and
   *  reload so the next status/recommend/tick sees it immediately. Pools
   *  without an admission config are refused — the toggle must not create a
   *  half-configured state. */
  setPoolManualActivityPolicy(poolId: string, policy: PoolManualActivityPolicy): boolean {
    const pool = this.cachedConfig?.pools.find((entry) => entry.poolId === poolId)
    if (!pool?.admission) {
      return false
    }
    if (!updatePoolManualActivityPolicy(this.userDataDir, poolId, policy)) {
      return false
    }
    this.reloadConfig()
    return true
  }

  /** Persist `offPeakDiscount.onlyDuringOffPeak` for one pool (issue #766) and
   *  reload so ranking sees the gate immediately. Pools without an
   *  `offPeakDiscount` block are refused — the toggle must not create a
   *  discount config the user never asked for. */
  setPoolOffPeakOnly(poolId: string, onlyDuringOffPeak: boolean): boolean {
    const pool = this.cachedConfig?.pools.find((entry) => entry.poolId === poolId)
    if (!pool?.offPeakDiscount) {
      return false
    }
    if (!updatePoolOffPeakOnly(this.userDataDir, poolId, onlyDuringOffPeak)) {
      return false
    }
    this.reloadConfig()
    return true
  }

  reserveLaunch(poolId: string, now = Date.now(), clientMutationId?: string): void {
    this.aggregator.reserveLaunch(poolId, now, clientMutationId)
  }

  releaseLaunch(poolId: string, clientMutationId?: string, now = Date.now()): void {
    this.aggregator.releaseLaunch(poolId, clientMutationId, now)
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

  /** Window-kind pools backed by at least one enabled Devin candidate — the
   *  only pools probe evidence may write (the account-level `/usage` panel
   *  cannot be attributed to a finer pool). */
  private devinWindowPoolIds(): string[] {
    const config = this.cachedConfig
    if (!config) {
      return []
    }
    const devinPoolIds = new Set(
      config.candidates
        .filter((candidate) => candidate.enabled && candidate.agent === 'devin')
        .map((candidate) => candidate.poolId)
    )
    return config.pools
      .filter((pool) => pool.kind === 'window' && devinPoolIds.has(pool.poolId))
      .map((pool) => pool.poolId)
  }

  private devinProbeTargetsStale(now: number): boolean {
    const poolIds = this.devinWindowPoolIds()
    if (poolIds.length === 0) {
      return false
    }
    return poolIds.some((poolId) => {
      const record = this.windowCache.getActiveRecord(poolId, now)
      return record === null || now - record.observedAt >= this.devinProbeIntervalMs
    })
  }

  /** Fire-and-forget probe kick for routing reads: serialized, interval-bound,
   *  and only when a Devin window pool lacks fresh observed data. */
  private kickDevinQuotaProbe(now: number): void {
    if (!this.probeDevinQuotaWindows || this.devinProbeInFlight !== null) {
      return
    }
    if (now - this.lastDevinProbeAt < this.devinProbeIntervalMs) {
      return
    }
    if (!this.devinProbeTargetsStale(now)) {
      return
    }
    void this.refreshDevinQuotaWindows(now).catch(() => {})
  }

  /** Runs one serialized probe and records its windows on every Devin window
   *  pool. Failures degrade to `false` — probing never blocks or breaks
   *  routing. */
  async refreshDevinQuotaWindows(now = Date.now()): Promise<boolean> {
    const probe = this.probeDevinQuotaWindows
    if (!probe || this.devinWindowPoolIds().length === 0) {
      return false
    }
    if (this.devinProbeInFlight !== null) {
      return this.devinProbeInFlight
    }
    const abort = new AbortController()
    this.devinProbeAbort = abort
    this.lastDevinProbeAt = now
    const run = (async (): Promise<boolean> => {
      try {
        const windows = await probe(abort.signal)
        if (abort.signal.aborted || !windows) {
          return false
        }
        return this.recordDevinProbeWindows(windows, now)
      } catch {
        return false
      } finally {
        if (this.devinProbeAbort === abort) {
          this.devinProbeAbort = null
        }
        this.devinProbeInFlight = null
      }
    })()
    this.devinProbeInFlight = run
    return run
  }

  private recordDevinProbeWindows(windows: DevinObservedWindows, now: number): boolean {
    const update: ObservedWindowUpdate = {}
    if (windows.primaryWindow !== undefined) {
      update.primaryWindow = windows.primaryWindow
    }
    if (windows.secondaryWindow !== undefined) {
      update.secondaryWindow = windows.secondaryWindow
    }
    if (update.primaryWindow === undefined && update.secondaryWindow === undefined) {
      return false
    }
    const poolIds = this.devinWindowPoolIds()
    const sourceKey = poolIds.length === 1 ? DEVIN_QUOTA_PROBE_SOURCE : undefined
    for (const poolId of poolIds) {
      this.windowCache.record(poolId, update, now, sourceKey)
    }
    return true
  }

  /** Issue #376: an unattended `recommend(mode:'auto')` must not inherit a
   *  live-quota observation older than the auto-admission bound — provider
   *  polling only runs while the window is focused and the Devin probe cadence
   *  is far longer, so unattended hosts otherwise deadlock against plan.py's
   *  snapshot-age gate. Enabled pools backed by a refreshable source trigger
   *  ONE merged, timeout-bounded refresh; a failed refresh keeps the old
   *  observation (fail-closed) and backs off instead of retrying every read. */
  private async refreshStaleLiveQuotaPools(now: number): Promise<void> {
    const config = this.cachedConfig
    if (!config) {
      return
    }
    const devinPoolIds = new Set(this.devinWindowPoolIds())
    const enabledPoolIds = new Set(
      config.candidates.filter((candidate) => candidate.enabled).map((c) => c.poolId)
    )
    const collectAutoSnapshots = () =>
      this.aggregator.collectSnapshots(config.pools, config.candidates, now, {
        liveQuotaMaxAgeMs: AUTO_LIVE_QUOTA_MAX_SNAPSHOT_AGE_MS
      })
    const snapshots = collectAutoSnapshots()
    const staleProviderPoolIds: string[] = []
    const staleDevinPoolIds: string[] = []
    for (const pool of config.pools) {
      if (!enabledPoolIds.has(pool.poolId)) {
        continue
      }
      const devinBacked = devinPoolIds.has(pool.poolId)
      if (pool.rateLimitSource === undefined && !devinBacked) {
        continue
      }
      if (isAutoFreshSnapshot(snapshots[pool.poolId])) {
        continue
      }
      if (pool.rateLimitSource !== undefined) {
        staleProviderPoolIds.push(pool.poolId)
      }
      if (devinBacked) {
        staleDevinPoolIds.push(pool.poolId)
      }
    }
    const needsProvider = staleProviderPoolIds.length > 0 && this.refreshRateLimits !== undefined
    const needsDevin = staleDevinPoolIds.length > 0 && this.probeDevinQuotaWindows !== undefined
    if (!needsProvider && !needsDevin) {
      return
    }
    if (this.liveQuotaRefreshInFlight !== null) {
      await this.awaitLiveQuotaRefresh(this.liveQuotaRefreshInFlight)
      return
    }
    const runProvider =
      needsProvider &&
      now - this.lastProviderRefreshAt >= AUTO_LIVE_QUOTA_REFRESH_MIN_INTERVAL_MS &&
      now - this.lastProviderRefreshFailedAt >= AUTO_LIVE_QUOTA_REFRESH_FAILURE_BACKOFF_MS
    const runDevin =
      needsDevin &&
      now - this.lastDevinAutoRefreshAt >= AUTO_LIVE_QUOTA_REFRESH_MIN_INTERVAL_MS &&
      now - this.lastDevinAutoRefreshFailedAt >= AUTO_LIVE_QUOTA_REFRESH_FAILURE_BACKOFF_MS
    if (!runProvider && !runDevin) {
      return
    }
    if (runProvider) {
      this.lastProviderRefreshAt = now
    }
    if (runDevin) {
      this.lastDevinAutoRefreshAt = now
    }
    const run = this.runLiveQuotaRefresh(runProvider, runDevin, now)
    this.liveQuotaRefreshInFlight = run
    void run.then(
      () => {
        if (this.liveQuotaRefreshInFlight === run) {
          this.liveQuotaRefreshInFlight = null
        }
      },
      () => {
        if (this.liveQuotaRefreshInFlight === run) {
          this.liveQuotaRefreshInFlight = null
        }
      }
    )
    const completed = await this.awaitLiveQuotaRefresh(run)
    if (!completed) {
      // A timed-out or errored task counts as a failed refresh for its source.
      if (runProvider) {
        this.lastProviderRefreshFailedAt = now
      }
      if (runDevin) {
        this.lastDevinAutoRefreshFailedAt = now
      }
      return
    }
    // Judge success from the observations themselves, not the task's return:
    // a provider cycle can resolve after recording an error, and a probe can
    // return windows the cache refuses to rank above the stale record.
    const after = collectAutoSnapshots()
    if (runProvider && !staleProviderPoolIds.every((id) => isAutoFreshSnapshot(after[id]))) {
      this.lastProviderRefreshFailedAt = now
    }
    if (runDevin && !staleDevinPoolIds.every((id) => isAutoFreshSnapshot(after[id]))) {
      this.lastDevinAutoRefreshFailedAt = now
    }
  }

  private getSoftBudgetReader(
    provider: SoftBudgetUsageProvider
  ): PiUsageCacheReader | TokenUsageCacheReader | null {
    try {
      if (provider === 'pi') {
        return this.getPiUsageReader?.() ?? null
      }
      if (provider === 'devin') {
        return this.getDevinUsageReader?.() ?? null
      }
      if (provider === 'trae') {
        return this.getTraeUsageReader?.() ?? null
      }
      return this.getCodebuddyUsageReader?.() ?? null
    } catch {
      return null
    }
  }

  /** Issue #377: after midnight, cached local usage scans still carry
   *  yesterday's completion day until something triggers a scan. Refresh
   *  stale enabled soft-budget usage readers once before auto admission so a
   *  healthy 0-record day resolves as 0% used instead of holding overnight. */
  private async refreshStaleSoftBudgetPools(now: number): Promise<void> {
    const config = this.cachedConfig
    if (!config) {
      return
    }
    const enabledPoolIds = new Set(
      config.candidates.filter((candidate) => candidate.enabled).map((c) => c.poolId)
    )
    const collectAutoSnapshots = () =>
      this.aggregator.collectSnapshots(config.pools, config.candidates, now, {
        liveQuotaMaxAgeMs: AUTO_LIVE_QUOTA_MAX_SNAPSHOT_AGE_MS
      })
    const snapshots = collectAutoSnapshots()
    const stalePoolsByProvider = new Map<SoftBudgetUsageProvider, string[]>()
    for (const pool of config.pools) {
      if (!enabledPoolIds.has(pool.poolId) || !pool.softBudget) {
        continue
      }
      const snapshot = snapshots[pool.poolId]
      if (snapshot?.source === 'live_quota' || isFreshSoftBudgetSnapshot(snapshot)) {
        continue
      }
      const provider = pool.softBudget.usageProvider
      const reader = this.getSoftBudgetReader(provider)
      if (!reader?.refresh) {
        continue
      }
      let enabled = false
      try {
        enabled = Boolean(reader.getScanState()?.enabled)
      } catch {
        enabled = false
      }
      if (!enabled) {
        continue
      }
      const list = stalePoolsByProvider.get(provider) ?? []
      list.push(pool.poolId)
      stalePoolsByProvider.set(provider, list)
    }
    if (stalePoolsByProvider.size === 0) {
      return
    }
    if (this.softBudgetRefreshInFlight !== null) {
      await this.awaitLiveQuotaRefresh(this.softBudgetRefreshInFlight)
      return
    }
    const providersToRun: SoftBudgetUsageProvider[] = []
    for (const provider of stalePoolsByProvider.keys()) {
      const lastAt = this.lastSoftBudgetRefreshAt.get(provider) ?? 0
      const lastFailedAt = this.lastSoftBudgetRefreshFailedAt.get(provider) ?? 0
      if (
        now - lastAt >= AUTO_LIVE_QUOTA_REFRESH_MIN_INTERVAL_MS &&
        now - lastFailedAt >= AUTO_LIVE_QUOTA_REFRESH_FAILURE_BACKOFF_MS
      ) {
        providersToRun.push(provider)
        this.lastSoftBudgetRefreshAt.set(provider, now)
      }
    }
    if (providersToRun.length === 0) {
      return
    }
    const run = Promise.all(
      providersToRun.map((provider) => {
        const reader = this.getSoftBudgetReader(provider)
        const refresh = reader?.refresh?.bind(reader)
        return refresh
          ? Promise.resolve()
              .then(() => refresh(true))
              .catch(() => undefined)
          : Promise.resolve()
      })
    ).then(() => undefined)
    this.softBudgetRefreshInFlight = run
    void run.finally(() => {
      if (this.softBudgetRefreshInFlight === run) {
        this.softBudgetRefreshInFlight = null
      }
    })
    const completed = await this.awaitLiveQuotaRefresh(run)
    if (!completed) {
      for (const provider of providersToRun) {
        this.lastSoftBudgetRefreshFailedAt.set(provider, now)
      }
      return
    }
    const after = collectAutoSnapshots()
    for (const provider of providersToRun) {
      const poolIds = stalePoolsByProvider.get(provider) ?? []
      if (!poolIds.every((id) => isFreshSoftBudgetSnapshot(after[id]))) {
        this.lastSoftBudgetRefreshFailedAt.set(provider, now)
      }
    }
  }

  private async runLiveQuotaRefresh(
    refreshProviders: boolean,
    probeDevin: boolean,
    now: number
  ): Promise<void> {
    const tasks: Promise<unknown>[] = []
    const rateLimitRefresh = this.refreshRateLimits
    if (refreshProviders && rateLimitRefresh) {
      tasks.push(
        Promise.resolve()
          .then(() => rateLimitRefresh())
          .catch(() => undefined)
      )
    }
    if (probeDevin) {
      tasks.push(this.refreshDevinQuotaWindows(now).catch(() => undefined))
    }
    if (tasks.length > 0) {
      await Promise.all(tasks)
    }
  }

  /** Bounds a merged refresh wait; returns false on timeout or error so the
   *  caller can back off while the underlying fetch settles on its own. */
  private async awaitLiveQuotaRefresh(refresh: Promise<void>): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | null = null
    const bounded = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), AUTO_LIVE_QUOTA_REFRESH_TIMEOUT_MS)
      timer.unref()
    })
    try {
      return await Promise.race([
        refresh.then(
          () => true,
          () => false
        ),
        bounded
      ])
    } finally {
      if (timer !== null) {
        clearTimeout(timer)
      }
    }
  }

  /** Periodic probe cadence (issue #310); reads also kick one on demand when
   *  the observed data is stale, so the first `recommend`/`getStatus` after a
   *  cold start already refreshes the cache. */
  startDevinQuotaProbing(intervalMs = this.devinProbeIntervalMs): void {
    if (!this.probeDevinQuotaWindows || this.devinProbeTimer !== null) {
      return
    }
    this.devinProbeTimer = setInterval(() => {
      void this.refreshDevinQuotaWindows().catch(() => {})
    }, intervalMs)
    this.devinProbeTimer.unref()
  }

  stopDevinQuotaProbing(): void {
    if (this.devinProbeTimer !== null) {
      clearInterval(this.devinProbeTimer)
      this.devinProbeTimer = null
    }
    this.devinProbeAbort?.abort()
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
