import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  collectActiveAgentTerminals,
  collectModelResolverTerminals,
  type AgentModelResolver
} from './agent-model-resolver'
import { collectPoolActivityEvidence, type PoolActivityEvidence } from './pool-activity-evidence'
import type { AgentStatusIpcPayload } from '../../shared/agent-status-ipc-payload'
import { AUTO_CONFIG, autoLimits } from './auto-admission-fixture'
import type { ProviderRateLimits } from '../../shared/rate-limit-types'
import { createEmptyRateLimitState } from '../../shared/rate-limit-state-factory'
import type { ActiveAgentTerminal } from './pool-state-aggregator'
import { AgentQuotaRoutingService, type AgentQuotaRoutingServiceDeps } from './service'
import type { PiUsageCacheReader } from './pi-soft-budget'
import { findAgentStatusRowForHandle, type AgentStatusRowMatch } from './auto-evolve-launches'
import { readCodexDefaultLaunchIdentity } from './codex-routing-profiles'
import { readAutoEvolveLaunchIdentity } from './auto-evolve-agent-specs'
import type { AntigravityModelCatalog } from './antigravity-model-catalog'
import { MANUAL_IDLE_COOLDOWN_MS, MANUAL_INPUT_PENDING_MS } from './pool-admission'

const CONFIG = {
  schemaVersion: 1,
  pools: [
    {
      poolId: 'devin_free',
      label: 'Devin Free',
      kind: 'rate_limit_only',
      costTier: 'free',
      maxConcurrency: 2,
      defaultCooldownSec: 60
    }
  ],
  candidates: [
    {
      candidateId: 'devin:free-flash',
      agent: 'devin',
      profile: 'swe-2-flash',
      poolId: 'devin_free',
      enabled: true,
      allowedTaskTiers: ['light', 'standard'],
      taskAffinity: { standard: 80 }
    }
  ]
}

describe('AgentQuotaRoutingService devin in-flight', () => {
  let userDataDir: string | null = null

  afterEach(() => {
    if (userDataDir) {
      rmSync(userDataDir, { recursive: true, force: true })
      userDataDir = null
    }
  })

  function makeService(terminals: ActiveAgentTerminal[], resolver: AgentModelResolver) {
    userDataDir = mkdtempSync(join(tmpdir(), 'quota-routing-'))
    writeFileSync(join(userDataDir, 'agent-quota-routing.json'), JSON.stringify(CONFIG))
    return new AgentQuotaRoutingService({
      userDataDir,
      getActiveAgentTerminals: () => terminals,
      agentModelResolver: resolver
    })
  }

  it('awaits one bounded refresh so a cold-cache status read sees in-flight > 0', async () => {
    const terminals: ActiveAgentTerminal[] = [
      { agent: 'devin', providerSessionId: 'shade-aries', connectionId: null }
    ]
    let warmed = false
    const prepare = vi.fn(async () => {
      warmed = true
    })
    const resolver: AgentModelResolver = {
      prepare,
      resolveTerminalModel: () => (warmed ? 'swe-2-flash-medium' : null),
      resolveModelFamily: (model) => (model === 'swe-2-flash-medium' ? 'swe-2-flash' : null)
    }
    const service = makeService(terminals, resolver)

    const status = await service.getStatus()

    expect(prepare).toHaveBeenCalledTimes(1)
    expect(status.pools[0]?.snapshot.activeInFlight).toBe(1)
    expect(status.candidates?.map((candidate) => candidate.candidateId)).toEqual([
      'devin:free-flash'
    ])

    const decision = await service.recommend()
    expect(decision.poolSnapshots.devin_free?.activeInFlight).toBe(1)
  })

  it('returns to 0 once the devin session is gone', async () => {
    let terminals: ActiveAgentTerminal[] = [
      { agent: 'devin', providerSessionId: 'shade-aries', connectionId: null }
    ]
    const resolver: AgentModelResolver = {
      prepare: async () => {},
      resolveTerminalModel: () => 'swe-2-flash-medium',
      resolveModelFamily: () => 'swe-2-flash'
    }
    userDataDir = mkdtempSync(join(tmpdir(), 'quota-routing-'))
    writeFileSync(join(userDataDir, 'agent-quota-routing.json'), JSON.stringify(CONFIG))
    const service = new AgentQuotaRoutingService({
      userDataDir,
      getActiveAgentTerminals: () => terminals,
      agentModelResolver: resolver
    })

    expect((await service.getStatus()).pools[0]?.snapshot.activeInFlight).toBe(1)

    terminals = []
    expect((await service.getStatus()).pools[0]?.snapshot.activeInFlight).toBe(0)
  })
})

describe('AgentQuotaRoutingService model-resolver warm terminals', () => {
  const NOW = Date.now()
  let userDataDir: string | null = null

  afterEach(() => {
    if (userDataDir) {
      rmSync(userDataDir, { recursive: true, force: true })
      userDataDir = null
    }
  })

  // Two devin pools so a model-less row is genuinely ambiguous without the
  // resolver; both read the codex windows so admission's only gate is the
  // manual-activity evidence.
  const TWO_DEVIN_POOL_CONFIG = {
    schemaVersion: 1,
    pools: ['devin_free', 'devin_plan'].map((poolId) => ({
      poolId,
      label: poolId,
      kind: 'window',
      costTier: 'subscription',
      maxConcurrency: 2,
      defaultCooldownSec: 60,
      rateLimitSource: { provider: 'codex' },
      admission: {
        windows: [
          { windowMinutes: 300, userReservePercent: 30, taskBufferPercent: 15 },
          { windowMinutes: 10080, userReservePercent: 30, taskBufferPercent: 8 }
        ]
      }
    })),
    candidates: [
      {
        candidateId: 'devin:free-flash',
        agent: 'devin',
        profile: 'swe-2-flash',
        poolId: 'devin_free',
        enabled: true,
        allowedTaskTiers: ['standard'],
        taskAffinity: {}
      },
      {
        candidateId: 'devin:plan-max',
        agent: 'devin',
        profile: 'swe-2-max',
        poolId: 'devin_plan',
        enabled: true,
        allowedTaskTiers: ['standard'],
        taskAffinity: {}
      }
    ]
  }

  // Every Devin terminal is an idle `done` row with no `model` — the exact
  // post-restart shape that starved the resolver caches.
  const DONE_ROWS: AgentStatusIpcPayload[] = [
    {
      paneKey: 'pane-done',
      connectionId: null,
      agentType: 'devin',
      state: 'done',
      prompt: '',
      receivedAt: NOW,
      stateStartedAt: NOW,
      providerSession: { key: 'session_id', id: 'sess-done-1' }
    }
  ]

  function coldResolver() {
    let warmed = false
    const prepare = vi.fn<AgentModelResolver['prepare']>(async () => {
      warmed = true
    })
    const resolver: AgentModelResolver = {
      prepare,
      resolveTerminalModel: (terminal) =>
        warmed && terminal.providerSessionId === 'sess-done-1' ? 'swe-2-flash-medium' : null,
      resolveModelFamily: (model) =>
        warmed && model === 'swe-2-flash-medium' ? 'swe-2-flash' : null
    }
    return { resolver, prepare }
  }

  function makeWarmedService(withModelResolverTerminals: boolean) {
    userDataDir = mkdtempSync(join(tmpdir(), 'quota-routing-'))
    writeFileSync(
      join(userDataDir, 'agent-quota-routing.json'),
      JSON.stringify(TWO_DEVIN_POOL_CONFIG)
    )
    const { resolver, prepare } = coldResolver()
    let service!: AgentQuotaRoutingService
    service = new AgentQuotaRoutingService({
      userDataDir,
      getRateLimitState: () => autoLimits(NOW),
      // In-flight counting still sees only working/blocked: done rows are
      // not active terminals.
      getActiveAgentTerminals: () => [],
      ...(withModelResolverTerminals
        ? {
            getModelResolverTerminals: () =>
              collectModelResolverTerminals(DONE_ROWS, () => 'pty-done')
          }
        : {}),
      agentModelResolver: resolver,
      getPoolActivityEvidence: () =>
        collectPoolActivityEvidence({
          getStatusRows: () => DONE_ROWS,
          getCandidates: () => service.getCandidates(),
          modelResolver: resolver,
          getLivePtyIdForPaneKey: () => 'pty-done',
          getLastDrivingInputAt: () => null,
          getLastOutputAt: () => null
        })
    })
    return { service, prepare }
  }

  it('warms the resolver from idle done rows so auto mode attributes devin pools', async () => {
    const { service, prepare } = makeWarmedService(true)

    const decision = await service.recommend({ mode: 'auto' }, NOW)

    expect(prepare).toHaveBeenCalledTimes(1)
    expect(prepare.mock.calls[0]?.[0]).toEqual([
      expect.objectContaining({ agent: 'devin', providerSessionId: 'sess-done-1' })
    ])
    for (const poolId of ['devin_free', 'devin_plan']) {
      expect(decision.poolSnapshots[poolId]?.activeInFlight).toBe(0)
      expect(decision.poolSnapshots[poolId]?.admission).toMatchObject({ status: 'admitted' })
    }
  })

  it('stays fail-closed on the active-terminals fallback when no wider feed is wired', async () => {
    const { service, prepare } = makeWarmedService(false)

    const decision = await service.recommend({ mode: 'auto' }, NOW)

    expect(prepare).not.toHaveBeenCalled()
    for (const poolId of ['devin_free', 'devin_plan']) {
      expect(decision.poolSnapshots[poolId]?.admission).toMatchObject({
        status: 'held',
        reason: 'activity_unverified'
      })
    }
  })
})

describe('AgentQuotaRoutingService devin quota probe', () => {
  const NOW = 1_800_000_000_000
  let userDataDir: string | null = null

  afterEach(() => {
    if (userDataDir) {
      rmSync(userDataDir, { recursive: true, force: true })
      userDataDir = null
    }
  })

  const PROBE_WINDOWS = {
    primaryWindow: {
      usedPercent: 35,
      windowMinutes: 1_440,
      resetsAt: NOW + 3_600_000,
      provenance: 'explicit' as const
    },
    secondaryWindow: {
      usedPercent: 45,
      windowMinutes: 10_080,
      resetsAt: NOW + 86_400_000,
      provenance: 'explicit' as const
    }
  }

  const WINDOW_CONFIG = {
    schemaVersion: 1,
    pools: [
      {
        poolId: 'devin_plan',
        label: 'Devin Plan',
        kind: 'window',
        costTier: 'subscription',
        maxConcurrency: 2,
        defaultCooldownSec: 60
      }
    ],
    candidates: [
      {
        candidateId: 'devin:plan-flash',
        agent: 'devin',
        profile: 'swe-2-flash',
        poolId: 'devin_plan',
        enabled: true,
        allowedTaskTiers: ['light', 'standard'],
        taskAffinity: { standard: 80 }
      }
    ]
  }

  function makeProbeService(
    probe: ((signal: AbortSignal) => Promise<typeof PROBE_WINDOWS | null>) | undefined,
    config: unknown = WINDOW_CONFIG
  ) {
    userDataDir = mkdtempSync(join(tmpdir(), 'quota-routing-'))
    writeFileSync(join(userDataDir, 'agent-quota-routing.json'), JSON.stringify(config))
    return new AgentQuotaRoutingService({
      userDataDir,
      probeDevinQuotaWindows: probe,
      devinQuotaProbeIntervalMs: 60_000
    })
  }

  it('records probe windows as attributed explicit evidence reaching P0', async () => {
    const service = makeProbeService(async () => PROBE_WINDOWS)

    await expect(service.refreshDevinQuotaWindows(NOW)).resolves.toBe(true)

    const decision = await service.recommend({ taskTier: 'standard' }, NOW + 1_000)
    const snapshot = decision.poolSnapshots.devin_plan
    expect(snapshot?.source).toBe('live_quota')
    expect(snapshot?.observationIsAttributed).toBe(true)
    expect(snapshot?.primaryWindow).toMatchObject({ usedPercent: 35, observedAt: NOW })
    const candidate = decision.rankedCandidates.find((c) => c.candidateId === 'devin:plan-flash')
    expect(candidate?.priority?.level).toBe('P0')
  })

  it('does not attribute one account-level probe across multiple Devin window pools', async () => {
    const service = makeProbeService(async () => PROBE_WINDOWS, {
      schemaVersion: 1,
      pools: [
        { ...WINDOW_CONFIG.pools[0] },
        {
          poolId: 'devin_plan_b',
          label: 'Devin Plan B',
          kind: 'window',
          costTier: 'subscription',
          maxConcurrency: 2,
          defaultCooldownSec: 60
        }
      ],
      candidates: [
        ...WINDOW_CONFIG.candidates,
        {
          candidateId: 'devin:plan-b-flash',
          agent: 'devin',
          profile: 'swe-2-flash',
          poolId: 'devin_plan_b',
          enabled: true,
          allowedTaskTiers: ['light', 'standard'],
          taskAffinity: { standard: 80 }
        }
      ]
    })

    await expect(service.refreshDevinQuotaWindows(NOW)).resolves.toBe(true)

    const decision = await service.recommend({ taskTier: 'standard' }, NOW + 1_000)
    for (const poolId of ['devin_plan', 'devin_plan_b']) {
      expect(decision.poolSnapshots[poolId]?.source).toBe('live_quota')
      expect(decision.poolSnapshots[poolId]?.observationIsAttributed).toBe(false)
    }
  })

  it('degrades to false and writes nothing when the probe fails', async () => {
    const service = makeProbeService(async () => null)

    await expect(service.refreshDevinQuotaWindows(NOW)).resolves.toBe(false)

    const decision = await service.recommend({ taskTier: 'standard' }, NOW + 1_000)
    expect(decision.poolSnapshots.devin_plan?.source).not.toBe('live_quota')
  })

  it('serializes concurrent probes into a single run', async () => {
    const resolvers: ((value: typeof PROBE_WINDOWS) => void)[] = []
    const probe = vi.fn(
      () =>
        new Promise<typeof PROBE_WINDOWS>((resolve) => {
          resolvers.push(resolve)
        })
    )
    const service = makeProbeService(probe)

    const first = service.refreshDevinQuotaWindows(NOW)
    const second = service.refreshDevinQuotaWindows(NOW + 1)
    expect(probe).toHaveBeenCalledTimes(1)

    resolvers[0]?.(PROBE_WINDOWS)
    await expect(first).resolves.toBe(true)
    await expect(second).resolves.toBe(true)
  })

  it('kicks an on-demand probe from recommend only while data is stale', async () => {
    const probe = vi.fn(async () => PROBE_WINDOWS)
    const service = makeProbeService(probe)

    const decisionPromise = service.recommend({ taskTier: 'standard' }, NOW)
    // The kick fires synchronously; the record lands once the probe resolves.
    expect(probe).toHaveBeenCalledTimes(1)
    await service.refreshDevinQuotaWindows(NOW)
    await decisionPromise

    // Fresh data plus the interval guard: no second probe on the next read.
    await service.recommend({ taskTier: 'standard' }, NOW + 1_000)
    expect(probe).toHaveBeenCalledTimes(1)

    const snapshot = (await service.recommend({ taskTier: 'standard' }, NOW + 2_000)).poolSnapshots
      .devin_plan
    expect(snapshot?.source).toBe('live_quota')
  })

  it('never probes when no enabled Devin candidate backs a window pool', async () => {
    const probe = vi.fn(async () => PROBE_WINDOWS)
    const service = makeProbeService(probe, {
      schemaVersion: 1,
      pools: [
        {
          poolId: 'devin_plan',
          label: 'Devin Plan',
          kind: 'window',
          costTier: 'subscription',
          maxConcurrency: 2,
          defaultCooldownSec: 60
        }
      ],
      candidates: [
        {
          candidateId: 'devin:plan-flash',
          agent: 'devin',
          profile: 'swe-2-flash',
          poolId: 'devin_plan',
          enabled: false,
          allowedTaskTiers: ['light', 'standard'],
          taskAffinity: { standard: 80 }
        }
      ]
    })

    await service.recommend({ taskTier: 'standard' }, NOW)
    await expect(service.refreshDevinQuotaWindows(NOW)).resolves.toBe(false)
    expect(probe).not.toHaveBeenCalled()
  })

  it('probe evidence displaces an unsourced explicit write but not vice versa', async () => {
    const service = makeProbeService(async () => PROBE_WINDOWS)

    // An unattributed manual write ranks below the probe's sourced explicit.
    service.recordObservedWindow(
      'devin_plan',
      {
        primaryWindow: {
          usedPercent: 90,
          windowMinutes: 1_440,
          resetsAt: NOW + 3_600_000,
          provenance: 'explicit'
        }
      },
      NOW - 1_000
    )
    await service.refreshDevinQuotaWindows(NOW)

    // A later unsourced write cannot displace the sourced probe slot.
    service.recordObservedWindow(
      'devin_plan',
      {
        primaryWindow: {
          usedPercent: 10,
          windowMinutes: 1_440,
          resetsAt: NOW + 3_600_000,
          provenance: 'explicit'
        }
      },
      NOW + 1_000
    )

    const decision = await service.recommend({ taskTier: 'standard' }, NOW + 2_000)
    const snapshot = decision.poolSnapshots.devin_plan
    expect(snapshot?.primaryWindow?.usedPercent).toBe(35)
    expect(snapshot?.secondaryWindow?.usedPercent).toBe(45)
    expect(snapshot?.observationIsAttributed).toBe(true)
  })
})

describe('AgentQuotaRoutingService listCandidates', () => {
  let userDataDir: string | null = null

  afterEach(() => {
    if (userDataDir) {
      rmSync(userDataDir, { recursive: true, force: true })
      userDataDir = null
    }
  })

  function makeDir(): string {
    userDataDir = mkdtempSync(join(tmpdir(), 'quota-routing-'))
    return userDataDir
  }

  function writeConfig(config: unknown): string {
    const dir = makeDir()
    writeFileSync(join(dir, 'agent-quota-routing.json'), JSON.stringify(config))
    return dir
  }

  const TWO_CANDIDATE_CONFIG = {
    schemaVersion: 1,
    pools: [
      {
        poolId: 'pool_a',
        label: 'Pool A',
        kind: 'rate_limit_only',
        costTier: 'free',
        maxConcurrency: 1,
        defaultCooldownSec: 30
      }
    ],
    candidates: [
      {
        candidateId: 'codex:default',
        agent: 'codex',
        profile: 'default',
        modelId: 'gpt-5.2-codex',
        poolId: 'pool_a',
        enabled: true,
        allowedTaskTiers: ['light', 'standard', 'heavy'],
        taskAffinity: { standard: 50 }
      },
      {
        candidateId: 'codex:disabled-alt',
        agent: 'codex',
        profile: 'alt-profile',
        poolId: 'pool_a',
        enabled: false,
        allowedTaskTiers: ['light'],
        taskAffinity: {}
      }
    ]
  }

  it('projects loaded candidates in config order with only launch fields', () => {
    const dir = writeConfig(TWO_CANDIDATE_CONFIG)
    const service = new AgentQuotaRoutingService({
      userDataDir: dir,
      getActiveAgentTerminals: undefined
    })

    const result = service.listCandidates()

    expect(result.status).toBe('loaded')
    expect(result.candidates).toEqual([
      {
        candidateId: 'codex:default',
        agent: 'codex',
        profile: 'default',
        modelId: 'gpt-5.2-codex',
        enabled: true
      },
      {
        candidateId: 'codex:disabled-alt',
        agent: 'codex',
        profile: 'alt-profile',
        enabled: false
      }
    ])
    // No config path, pools, ranking or routing metadata crosses the wire.
    expect(Object.keys(result).sort()).toEqual(['candidates', 'status'])
    for (const candidate of result.candidates) {
      expect(Object.keys(candidate).sort()).toEqual(
        candidate.candidateId === 'codex:default'
          ? ['agent', 'candidateId', 'enabled', 'modelId', 'profile']
          : ['agent', 'candidateId', 'enabled', 'profile']
      )
    }
  })

  it('reports loaded with an empty candidate set', () => {
    const dir = writeConfig({ schemaVersion: 1, pools: [], candidates: [] })
    const service = new AgentQuotaRoutingService({
      userDataDir: dir,
      getActiveAgentTerminals: undefined
    })

    expect(service.listCandidates()).toEqual({ status: 'loaded', candidates: [] })
  })

  it('reports missing when no config file exists', () => {
    const dir = makeDir()
    const service = new AgentQuotaRoutingService({
      userDataDir: dir,
      getActiveAgentTerminals: undefined
    })

    expect(service.listCandidates()).toEqual({ status: 'missing', candidates: [] })
  })

  it('reports invalid with a reason that carries no local path', () => {
    const dir = makeDir()
    writeFileSync(join(dir, 'agent-quota-routing.json'), 'not json')
    const service = new AgentQuotaRoutingService({
      userDataDir: dir,
      getActiveAgentTerminals: undefined
    })

    const result = service.listCandidates()

    expect(result.status).toBe('invalid')
    expect(result.candidates).toEqual([])
    expect(result.error).toBeTruthy()
    expect(result.error).not.toContain(dir)
    expect(result.error).not.toContain('agent-quota-routing.json')
  })

  // EACCES is the only load failure whose message embeds the config path;
  // root can still read a mode-000 file, so the fixture cannot produce it.
  it.skipIf(typeof process.getuid === 'function' && process.getuid() === 0)(
    'strips the config path from filesystem-error reasons',
    () => {
      const dir = makeDir()
      const configPath = join(dir, 'agent-quota-routing.json')
      writeFileSync(configPath, JSON.stringify(TWO_CANDIDATE_CONFIG))
      chmodSync(configPath, 0o000)
      try {
        const service = new AgentQuotaRoutingService({
          userDataDir: dir,
          getActiveAgentTerminals: undefined
        })

        const result = service.listCandidates()

        expect(result.status).toBe('invalid')
        expect(result.error).not.toContain(dir)
        expect(result.error).not.toContain(configPath)
      } finally {
        chmodSync(configPath, 0o600)
      }
    }
  )

  it('reads the reloaded config and never touches terminals or usage collection', () => {
    const dir = writeConfig(TWO_CANDIDATE_CONFIG)
    const getActiveAgentTerminals = vi.fn((): ActiveAgentTerminal[] => [
      { agent: 'codex', providerSessionId: 'sess-1', connectionId: null }
    ])
    const prepare = vi.fn(async () => {})
    const resolver: AgentModelResolver = {
      prepare,
      resolveTerminalModel: () => null,
      resolveModelFamily: () => null
    }
    const service = new AgentQuotaRoutingService({
      userDataDir: dir,
      getActiveAgentTerminals,
      agentModelResolver: resolver
    })

    expect(service.listCandidates().candidates).toHaveLength(2)
    expect(getActiveAgentTerminals).not.toHaveBeenCalled()
    expect(prepare).not.toHaveBeenCalled()

    writeFileSync(
      join(dir, 'agent-quota-routing.json'),
      JSON.stringify({
        schemaVersion: 1,
        pools: TWO_CANDIDATE_CONFIG.pools,
        candidates: [TWO_CANDIDATE_CONFIG.candidates[0]]
      })
    )
    service.reloadConfig()

    const reloaded = service.listCandidates()
    expect(reloaded.status).toBe('loaded')
    expect(reloaded.candidates.map((candidate) => candidate.candidateId)).toEqual(['codex:default'])
    expect(getActiveAgentTerminals).not.toHaveBeenCalled()
    expect(prepare).not.toHaveBeenCalled()
  })
})

describe('AgentQuotaRoutingService auto-evolve admission and launch binding', () => {
  let userDataDir: string | null = null
  const NOW = Date.now()

  afterEach(() => {
    if (userDataDir) {
      rmSync(userDataDir, { recursive: true, force: true })
      userDataDir = null
    }
  })

  const limits = () => autoLimits(NOW)

  function makeAutoService(
    overrides: {
      config?: unknown
      readTraeHookStatus?: AgentQuotaRoutingServiceDeps['readTraeHookStatus']
      defaultModel?: () => string | null
      launchIdentity?: (
        agent: string,
        profile?: string,
        antigravityCatalog?: AntigravityModelCatalog | null
      ) => { profile: string; modelId: string | null } | null
      statusRow?: (terminalHandle: string) => AgentStatusRowMatch | null
      modelResolver?: AgentModelResolver
      piUsageReader?: PiUsageCacheReader | null
      antigravityCatalog?: {
        prepare(): Promise<void>
        getCatalog(): AntigravityModelCatalog | null
      }
      rateLimits?: () => ReturnType<typeof autoLimits>
      activityEvidence?: PoolActivityEvidence
    } = {}
  ) {
    userDataDir = mkdtempSync(join(tmpdir(), 'quota-routing-'))
    writeFileSync(
      join(userDataDir, 'agent-quota-routing.json'),
      JSON.stringify(overrides.config ?? AUTO_CONFIG)
    )
    return new AgentQuotaRoutingService({
      userDataDir,
      readTraeHookStatus: overrides.readTraeHookStatus,
      getTraeUsageReader: () => ({
        getScanState: () => ({ enabled: true, lastScanCompletedAt: NOW, lastScanError: null }),
        getCachedDailyAggregates: () => []
      }),
      getRateLimitState: overrides.rateLimits ?? limits,
      getPoolActivityEvidence: () =>
        overrides.activityEvidence ?? {
          byPool: new Map(),
          poolsWithUnattributedRows: new Set()
        },
      readDefaultLaunchIdentity:
        overrides.launchIdentity ??
        ((agent, profile) => {
          if (profile && userDataDir) {
            return readCodexDefaultLaunchIdentity(userDataDir, profile)
          }
          return agent === 'codex'
            ? {
                profile: 'default',
                modelId: overrides.defaultModel ? overrides.defaultModel() : 'gpt-5.2-codex'
              }
            : null
        }),
      findAgentStatusRow: overrides.statusRow,
      agentModelResolver: overrides.modelResolver,
      antigravityCatalog: overrides.antigravityCatalog,
      getPiUsageReader: () => overrides.piUsageReader ?? null
    })
  }

  const trae = {
    candidateId: 'trae:model',
    agent: 'trae',
    profile: 'model',
    modelId: 'model',
    poolId: 'trae_pool'
  }

  function withTrae(
    readTraeHookStatus?: AgentQuotaRoutingServiceDeps['readTraeHookStatus'],
    statusRow?: () => AgentStatusRowMatch
  ) {
    return makeAutoService({
      config: {
        ...AUTO_CONFIG,
        pools: [
          ...AUTO_CONFIG.pools,
          {
            ...CONFIG.pools[0],
            label: 'Trae',
            poolId: trae.poolId,
            softBudget: { window: 'daily', usageProvider: 'trae', maxTokens: 1000 },
            admission: { softBudget: { maxUsedPercent: 90, inFlightTaskPercent: 5 } }
          }
        ],
        candidates: [{ ...AUTO_CONFIG.candidates[0], ...trae }, ...AUTO_CONFIG.candidates]
      },
      launchIdentity: (agent) => (agent === 'trae' ? trae : AUTO_CONFIG.candidates[0]),
      statusRow,
      readTraeHookStatus
    })
  }

  it.each([
    [undefined, 'trae_hook_unverified'],
    [
      () => {
        throw new Error('unreadable')
      },
      'trae_hook_unverified'
    ],
    [
      () => ({ agent: 'trae', state: 'not_installed' as const, managedHooksPresent: false }),
      'trae_hook_missing'
    ],
    [
      () => ({ agent: 'trae', state: 'installed' as const, managedHooksPresent: false }),
      'trae_hook_unverified'
    ]
  ] as const)('excludes unproven Trae hooks only in auto mode (%#)', async (read, reason) => {
    const service = withTrae(read)
    const result = await service.recommend({ mode: 'auto' }, NOW)
    expect(result.selectedCandidateId).toBe('codex:default')
    expect(result.rankedCandidates.find((row) => row.agent === 'trae')?.skipReasons).toContain(
      reason
    )
    expect(
      (await service.recommend({ mode: 'auto', autoEvolveCandidate: trae }, NOW))
        .selectedCandidateId
    ).toBeNull()
    expect(
      (await service.recommend({}, NOW)).rankedCandidates.find((row) => row.agent === 'trae')
        ?.eligible
    ).toBe(true)
  })

  it('rechecks Trae before reservation without requiring a future session', async () => {
    let installed = true
    const row: AgentStatusRowMatch = { agent: 'trae', model: trae.modelId }
    const service = withTrae(
      () => ({ agent: 'trae', state: 'installed', managedHooksPresent: installed }),
      () => row
    )
    const options = { mode: 'auto' as const, autoEvolveCandidate: trae, clientMutationId: 'hook' }
    expect(await service.recommend(options, NOW)).toMatchObject({
      selectedCandidateId: trae.candidateId,
      traeHookReady: true
    })
    installed = false
    expect(await service.takeAutoEvolveRecommendation('hook', NOW)).toBeNull()
    installed = true
    await service.recommend(options, NOW)
    const bound = await service.takeAutoEvolveRecommendation('hook', NOW)
    if (!bound) {
      throw new Error('Expected Trae admission')
    }
    const terminalHandle = 'worker'
    service.autoEvolve.noteAutoEvolveLaunch({ ...bound, terminalHandle })
    const outcome = () => service.autoEvolve.recordLaunchOutcome({ terminalHandle })
    expect(outcome().status).toBe('pending')
    row.providerSessionId = 'session'
    expect(outcome().status).toBe('verified')
  })

  it('pins a named profile without fallback and rechecks independent evidence on create and outcome', async () => {
    const explicit = {
      candidateId: 'codex:fast',
      agent: 'codex',
      profile: 'fast',
      modelId: 'example-fast',
      poolId: 'codex_pool'
    }
    const service = makeAutoService({
      statusRow: () => ({ agent: 'codex', model: explicit.modelId }),
      config: {
        ...AUTO_CONFIG,
        candidates: [...AUTO_CONFIG.candidates, { ...AUTO_CONFIG.candidates[0], ...explicit }]
      }
    })
    const options = {
      mode: 'auto' as const,
      clientMutationId: 'named',
      autoEvolveCandidate: explicit
    }
    const dir = dirname(service.getConfigPath())
    const profileFile = (name: string) => join(dir, `${name}.config.toml`)
    vi.stubEnv('CODEX_HOME', dir)
    try {
      expect((await service.recommend(options, NOW)).selectedCandidateId).toBeNull()
      writeFileSync(profileFile('fast'), 'model = "unsupported"')
      expect((await service.recommend(options, NOW)).selectedCandidateId).toBeNull()
      writeFileSync(profileFile('fast'), 'model = "example-fast"')
      expect((await service.recommend(options, NOW)).autoEvolveCandidate).toEqual(explicit)
      writeFileSync(profileFile('second'), 'model = "example-fast"')
      expect(await service.takeAutoEvolveRecommendation('named', NOW)).toBeNull()
      writeFileSync(profileFile('second'), 'model = "example-deep"')
      await service.recommend(options, NOW)
      const bound = await service.takeAutoEvolveRecommendation('named', NOW)
      if (!bound) {
        throw new Error('Expected a verified named profile')
      }
      const terminalHandle = 'term_named'
      service.autoEvolve.noteAutoEvolveLaunch({ ...bound, terminalHandle })
      writeFileSync(profileFile('fast'), 'model = "changed"')
      expect(service.autoEvolve.recordLaunchOutcome({ terminalHandle })).toEqual({
        status: 'unverified'
      })
      writeFileSync(profileFile('fast'), 'model = "example-fast"')
      expect(service.autoEvolve.launchGateSkipReasons(explicit).get(explicit.candidateId)).toBe(
        'launch_path_disabled'
      )
      // Named profiles need a standalone file, the default provider, and a unique model.
      writeFileSync(join(dir, 'config.toml'), 'model = "example-default"')
      writeFileSync(profileFile('fast'), 'model = "example-default"')
      expect(readCodexDefaultLaunchIdentity(dir, 'fast')).toBeNull()
      writeFileSync(join(dir, 'config.toml'), 'model = "example-default"\nmodel_provider = "other"')
      writeFileSync(profileFile('fast'), 'model = "example-fast"')
      expect(readCodexDefaultLaunchIdentity(dir, 'fast')).toBeNull()
      writeFileSync(join(dir, 'config.toml'), '[profiles.fast]\nmodel = "example-fast"')
      rmSync(profileFile('fast'))
      expect(readCodexDefaultLaunchIdentity(dir, 'fast')).toBeNull()
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('binds the selected quadruple to clientMutationId for mode:auto', async () => {
    const service = makeAutoService()
    const decision = await service.recommend({ mode: 'auto', clientMutationId: 'mut-1' }, NOW)
    expect(decision.selectedCandidateId).toBe('codex:default')
    expect(decision.mode).toBe('auto')
    const bound = await service.takeAutoEvolveRecommendation('mut-1', NOW)
    expect(bound).toMatchObject({
      agent: 'codex',
      profile: 'default',
      modelId: 'gpt-5.2-codex',
      candidateId: 'codex:default',
      poolId: 'codex_pool'
    })
    expect(await service.takeAutoEvolveRecommendation('mut-1', NOW)).toBeNull()
  })

  it('reserves the last window buffer before another concurrent create can spend it', async () => {
    const service = makeAutoService()
    const ids = ['first', 'second']
    for (const clientMutationId of ids) {
      const decision = await service.recommend({ mode: 'auto', clientMutationId }, NOW)
      expect(decision.selectedCandidateId).toBe('codex:default')
    }
    const launches = await Promise.all(
      ids.map((id) => service.takeAutoEvolveRecommendation(id, NOW + 1))
    )
    expect(launches.filter(Boolean)).toHaveLength(1)
  })

  it('rejects a bound launch when defaults drift between ranking and create', async () => {
    let model = 'gpt-5.2-codex'
    const service = makeAutoService({ defaultModel: () => model })
    const decision = await service.recommend({ mode: 'auto', clientMutationId: 'mut-1' }, NOW)
    expect(decision.selectedCandidateId).toBe('codex:default')
    model = 'another-model'
    expect(await service.takeAutoEvolveRecommendation('mut-1', NOW + 1)).toBeNull()
  })

  it('holds auto requests on pools without admission config while advisory still ranks', async () => {
    const config = {
      ...AUTO_CONFIG,
      pools: AUTO_CONFIG.pools.map(({ admission: _admission, ...pool }) => pool)
    }
    const service = makeAutoService({ config })
    const auto = await service.recommend({ mode: 'auto' }, NOW)
    expect(auto.selectedCandidateId).toBeNull()
    expect(auto.rankedCandidates[0]?.skipReasons).toContain('pool_admission_held')
    const advisory = await service.recommend({}, NOW)
    expect(advisory.selectedCandidateId).toBe('codex:default')
  })

  it('echoes an explicit candidate the admission hold keeps unselected', async () => {
    const explicit = {
      candidateId: 'codex:default',
      agent: 'codex',
      profile: 'default',
      modelId: 'gpt-5.2-codex',
      poolId: 'codex_pool'
    }
    const service = makeAutoService({
      launchIdentity: () => ({ profile: 'default', modelId: 'gpt-5.2-codex' }),
      config: {
        ...AUTO_CONFIG,
        pools: AUTO_CONFIG.pools.map(({ admission: _admission, ...pool }) => pool)
      }
    })
    const decision = await service.recommend(
      { mode: 'auto', clientMutationId: 'held-1', autoEvolveCandidate: explicit },
      NOW
    )
    expect(decision.selectedCandidateId).toBeNull()
    expect(decision.autoEvolveCandidate).toEqual(explicit)
    expect(decision.rankedCandidates[0]?.skipReasons).toContain('pool_admission_held')
    // No selection means nothing binds: the mutation id stays unspent.
    expect(await service.takeAutoEvolveRecommendation('held-1', NOW)).toBeNull()
  })

  it('holds auto requests when manual-activity evidence is unavailable', async () => {
    userDataDir = mkdtempSync(join(tmpdir(), 'quota-routing-'))
    writeFileSync(join(userDataDir, 'agent-quota-routing.json'), JSON.stringify(AUTO_CONFIG))
    const service = new AgentQuotaRoutingService({
      userDataDir,
      getRateLimitState: limits,
      readDefaultLaunchIdentity: () => ({ profile: 'default', modelId: 'gpt-5.2-codex' })
      // no getPoolActivityEvidence: the host cannot prove quiet
    })
    const decision = await service.recommend({ mode: 'auto' }, NOW)
    expect(decision.selectedCandidateId).toBeNull()
    expect(decision.rankedCandidates[0]?.skipReasons).toContain('pool_admission_held')
  })

  it('setPoolManualActivityPolicy persists allow_parallel and admits under fresh manual activity', async () => {
    const busyEvidence: PoolActivityEvidence = {
      byPool: new Map([
        [
          'codex_pool',
          {
            nonAutoAgentActive: true,
            nonAutoAgentEndedAt: null,
            ptyActivity: [],
            evidenceAvailable: true
          }
        ]
      ]),
      poolsWithUnattributedRows: new Set()
    }
    const service = makeAutoService({ activityEvidence: busyEvidence })
    const held = await service.recommend({ mode: 'auto' }, NOW)
    expect(held.poolSnapshots.codex_pool?.admission).toMatchObject({
      status: 'held',
      reason: 'manual_activity'
    })
    expect(held.selectedCandidateId).toBeNull()

    expect(service.setPoolManualActivityPolicy('codex_pool', 'allow_parallel')).toBe(true)
    const onDisk: { pools: { admission?: Record<string, unknown> }[] } = JSON.parse(
      readFileSync(service.getConfigPath(), 'utf-8')
    )
    expect(onDisk.pools[0].admission?.manualActivityPolicy).toBe('allow_parallel')

    // reloadConfig cleared the pool's activity state; the still-busy evidence
    // re-arms but allow_parallel no longer consults it.
    const admitted = await service.recommend({ mode: 'auto' }, NOW)
    expect(admitted.poolSnapshots.codex_pool?.admission).toEqual({ status: 'admitted' })
    expect(admitted.selectedCandidateId).toBe('codex:default')
  })

  it('setPoolManualActivityPolicy refuses pools without admission or unknown ids', () => {
    const config = {
      ...AUTO_CONFIG,
      pools: AUTO_CONFIG.pools.map(({ admission: _admission, ...pool }) => pool)
    }
    const service = makeAutoService({ config })
    expect(service.setPoolManualActivityPolicy('codex_pool', 'allow_parallel')).toBe(false)
    expect(service.setPoolManualActivityPolicy('missing_pool', 'allow_parallel')).toBe(false)
  })

  it('setPoolOffPeakOnly persists the gate and reloads it into status (issue #766)', async () => {
    const config = {
      schemaVersion: 1,
      pools: [
        {
          poolId: 'api_pool',
          label: 'API Pool',
          kind: 'credits',
          costTier: 'credits',
          maxConcurrency: 2,
          defaultCooldownSec: 60,
          offPeakDiscount: {
            discountMultiplier: 0.5,
            offPeakWindowsUtc: [{ startUtc: '10:00', endUtc: '01:00' }]
          }
        }
      ],
      candidates: [
        {
          candidateId: 'pi:api',
          agent: 'pi',
          profile: 'default',
          poolId: 'api_pool',
          enabled: true,
          allowedTaskTiers: ['light', 'standard', 'heavy'],
          taskAffinity: {}
        }
      ]
    }
    const service = makeAutoService({ config })

    expect(service.setPoolOffPeakOnly('api_pool', true)).toBe(true)
    const onDisk: {
      pools: { offPeakDiscount?: Record<string, unknown> }[]
    } = JSON.parse(readFileSync(service.getConfigPath(), 'utf-8'))
    expect(onDisk.pools[0].offPeakDiscount?.onlyDuringOffPeak).toBe(true)

    const status = await service.getStatus()
    expect(status.pools[0]?.config.offPeakDiscount?.onlyDuringOffPeak).toBe(true)

    expect(service.setPoolOffPeakOnly('api_pool', false)).toBe(true)
    const off: { pools: { offPeakDiscount?: Record<string, unknown> }[] } = JSON.parse(
      readFileSync(service.getConfigPath(), 'utf-8')
    )
    expect(off.pools[0].offPeakDiscount?.onlyDuringOffPeak).toBe(false)
  })

  it('setPoolOffPeakOnly refuses pools without offPeakDiscount or unknown ids', () => {
    const service = makeAutoService()
    expect(service.setPoolOffPeakOnly('codex_pool', true)).toBe(false)
    expect(service.setPoolOffPeakOnly('missing_pool', true)).toBe(false)
  })

  it('verifies post-launch identity from the host status row and disables on mismatch', async () => {
    let statusRow: { agent: string | null; model: string | null } | null = {
      agent: 'codex',
      model: 'gpt-5.2-codex'
    }
    const service = makeAutoService({ statusRow: () => statusRow })
    service.autoEvolve.noteAutoEvolveLaunch({
      agent: 'codex',
      terminalHandle: 'term_1',
      candidateId: 'codex:default',
      poolId: 'codex_pool',
      profile: 'default',
      modelId: 'gpt-5.2-codex',
      now: NOW
    })
    expect(service.autoEvolve.recordLaunchOutcome({ terminalHandle: 'term_1', now: NOW })).toEqual({
      status: 'verified',
      poolId: 'codex_pool'
    })

    // A second launch whose status row reports a different agent mismatches
    // and disables the path for every later auto request.
    service.autoEvolve.noteAutoEvolveLaunch({
      agent: 'codex',
      terminalHandle: 'term_2',
      candidateId: 'codex:default',
      poolId: 'codex_pool',
      profile: 'default',
      modelId: 'gpt-5.2-codex',
      now: NOW
    })
    statusRow = { agent: 'claude', model: 'gpt-5.2-codex' }
    expect(
      service.autoEvolve.recordLaunchOutcome({ terminalHandle: 'term_2', now: NOW })
    ).toMatchObject({
      status: 'mismatch'
    })
    const decision = await service.recommend({ mode: 'auto' }, NOW)
    expect(decision.selectedCandidateId).toBeNull()
    expect(decision.rankedCandidates[0]?.skipReasons).toContain('launch_path_disabled')
    // Advisory ranking is unaffected by the disabled auto path.
    const advisory = await service.recommend({}, NOW)
    expect(advisory.selectedCandidateId).toBe('codex:default')
  })

  it('reports pending while the status row has not landed and keeps the launch record', async () => {
    let statusRow: { agent: string | null; model: string | null } | null = null
    const service = makeAutoService({ statusRow: () => statusRow })
    service.autoEvolve.noteAutoEvolveLaunch({
      agent: 'codex',
      terminalHandle: 'term_pending',
      candidateId: 'codex:default',
      poolId: 'codex_pool',
      profile: 'default',
      modelId: 'gpt-5.2-codex',
      now: NOW
    })
    expect(
      service.autoEvolve.recordLaunchOutcome({ terminalHandle: 'term_pending', now: NOW })
    ).toEqual({ status: 'pending' })
    // The record survives: a later poll verifies once the row lands.
    statusRow = { agent: 'codex', model: 'gpt-5.2-codex' }
    expect(
      service.autoEvolve.recordLaunchOutcome({ terminalHandle: 'term_pending', now: NOW })
    ).toEqual({ status: 'verified', poolId: 'codex_pool' })
    expect(
      service.autoEvolve.recordLaunchOutcome({ terminalHandle: 'term_pending', now: NOW })
    ).toEqual({ status: 'unknown_launch' })
  })

  it('verifies the generated codex no-override row through the bare identity', async () => {
    // The generator emits this row only when no named profile claims the
    // model; admission and the explicit outcome check both resolve it through
    // the bare launch identity rather than a same-named --profile.
    const explicit = {
      candidateId: 'codex:gpt-5.2-codex',
      agent: 'codex',
      profile: 'gpt-5.2-codex',
      modelId: 'gpt-5.2-codex',
      poolId: 'codex_pool'
    }
    const service = makeAutoService({
      config: {
        ...AUTO_CONFIG,
        candidates: [{ ...AUTO_CONFIG.candidates[0], ...explicit }]
      },
      launchIdentity: (agent, profile) => {
        if (agent !== 'codex') {
          return null
        }
        // Bare identity (no profile) is the default model; a named 'fast'
        // profile has its own model. Any other named profile does not exist
        // and must not be inferred from a matching model name.
        if (profile === undefined) {
          return { profile: 'gpt-5.2-codex', modelId: 'gpt-5.2-codex' }
        }
        return profile === 'fast' ? { profile: 'fast', modelId: 'example-fast' } : null
      },
      statusRow: () => ({ agent: 'codex', model: 'gpt-5.2-codex' })
    })
    service.autoEvolve.noteAutoEvolveLaunch({
      explicit,
      agent: 'codex',
      terminalHandle: 'term_default_row',
      candidateId: explicit.candidateId,
      poolId: explicit.poolId,
      profile: explicit.profile,
      modelId: explicit.modelId,
      now: NOW
    })
    expect(
      service.autoEvolve.recordLaunchOutcome({ terminalHandle: 'term_default_row', now: NOW })
    ).toEqual({
      status: 'verified',
      agent: 'codex',
      profile: 'gpt-5.2-codex',
      modelId: 'gpt-5.2-codex',
      candidateId: 'codex:gpt-5.2-codex',
      poolId: 'codex_pool'
    })
  })

  it('keeps an explicit launch pending instead of disabling the path early', async () => {
    const explicit = {
      candidateId: 'codex:fast',
      agent: 'codex',
      profile: 'fast',
      modelId: 'example-fast',
      poolId: 'codex_pool'
    }
    const service = makeAutoService({
      statusRow: () => null,
      config: {
        ...AUTO_CONFIG,
        candidates: [...AUTO_CONFIG.candidates, { ...AUTO_CONFIG.candidates[0], ...explicit }]
      }
    })
    service.autoEvolve.noteAutoEvolveLaunch({
      explicit,
      agent: 'codex',
      terminalHandle: 'term_explicit_pending',
      candidateId: explicit.candidateId,
      poolId: explicit.poolId,
      profile: explicit.profile,
      modelId: explicit.modelId,
      now: NOW
    })
    expect(
      service.autoEvolve.recordLaunchOutcome({
        terminalHandle: 'term_explicit_pending',
        now: NOW
      })
    ).toEqual({ status: 'pending' })
    // Pending consumes nothing: the path is not disabled, only awaiting proof.
    expect(service.autoEvolve.launchGateSkipReasons(explicit).get(explicit.candidateId)).toBe(
      'launch_path_unverified'
    )
  })

  it('matches hook status rows by paneKey when terminalHandle is omitted, without cross-binding', () => {
    const paneKey = 'tab-1:leaf-1'
    expect(
      findAgentStatusRowForHandle(
        [{ paneKey, agentType: 'codex', model: 'gpt-6.2-sol', connectionId: null }],
        'term_launched',
        paneKey
      )
    ).toMatchObject({ agent: 'codex', model: 'gpt-6.2-sol' })

    // A row explicitly bound to another handle must not match via paneKey.
    expect(
      findAgentStatusRowForHandle(
        [{ terminalHandle: 'term_other', paneKey, agentType: 'codex', model: 'gpt-6.2-sol' }],
        'term_launched',
        paneKey
      )
    ).toBeNull()

    // Restored-unconfirmed and remote rows stay rejected.
    expect(
      findAgentStatusRowForHandle(
        [{ paneKey, agentType: 'codex', model: 'gpt-6.2-sol', restoredUnconfirmed: true }],
        'term_launched',
        paneKey
      )
    ).toBeNull()
    expect(
      findAgentStatusRowForHandle(
        [{ paneKey, agentType: 'codex', model: 'gpt-6.2-sol', connectionId: 'ssh:host' }],
        'term_launched',
        paneKey
      )
    ).toBeNull()
  })

  const DEVIN_WINDOW_CONFIG = {
    schemaVersion: 1,
    pools: [
      {
        poolId: 'devin_pool',
        label: 'Devin',
        kind: 'window',
        costTier: 'subscription',
        maxConcurrency: 2,
        defaultCooldownSec: 60,
        softBudget: { window: 'monthly', usageProvider: 'devin', maxTokens: 1000 }
      }
    ],
    candidates: [
      {
        candidateId: 'devin:swe-2-flash',
        agent: 'devin',
        profile: 'swe-2-flash',
        modelId: 'swe-2-flash-medium',
        poolId: 'devin_pool',
        enabled: true,
        allowedTaskTiers: ['light', 'standard', 'heavy'],
        taskAffinity: {}
      }
    ]
  }

  const devinLaunchIdentity = (agent: string) =>
    agent === 'devin' ? { profile: 'swe-2-flash', modelId: 'swe-2-flash-medium' } : null

  it('verifies a devin launch outcome through the sessions.db model resolver', async () => {
    const prepare = vi.fn(async () => {})
    const service = makeAutoService({
      config: DEVIN_WINDOW_CONFIG,
      launchIdentity: devinLaunchIdentity,
      statusRow: () => ({ agent: 'devin', providerSessionId: 'sess-1' }),
      modelResolver: {
        resolveTerminalModel: () => 'swe-2-flash-medium',
        resolveModelFamily: () => null,
        prepare
      }
    })
    service.autoEvolve.noteAutoEvolveLaunch({
      agent: 'devin',
      profile: 'swe-2-flash',
      modelId: 'swe-2-flash-medium',
      candidateId: 'devin:swe-2-flash',
      poolId: 'devin_pool',
      terminalHandle: 'term_devin'
    })
    await service.prepareAutoEvolveLaunchOutcome('term_devin')
    expect(prepare).toHaveBeenCalledOnce()
    expect(service.autoEvolve.recordLaunchOutcome({ terminalHandle: 'term_devin' })).toEqual({
      status: 'verified',
      poolId: 'devin_pool'
    })
  })

  it('keeps a devin launch pending while the model resolver has no evidence', async () => {
    const service = makeAutoService({
      config: DEVIN_WINDOW_CONFIG,
      launchIdentity: devinLaunchIdentity,
      statusRow: () => ({ agent: 'devin', providerSessionId: 'sess-1' }),
      modelResolver: {
        resolveTerminalModel: () => null,
        resolveModelFamily: () => null,
        prepare: async () => {}
      }
    })
    service.autoEvolve.noteAutoEvolveLaunch({
      agent: 'devin',
      profile: 'swe-2-flash',
      modelId: 'swe-2-flash-medium',
      candidateId: 'devin:swe-2-flash',
      poolId: 'devin_pool',
      terminalHandle: 'term_devin_pending'
    })
    expect(
      service.autoEvolve.recordLaunchOutcome({ terminalHandle: 'term_devin_pending' })
    ).toEqual({ status: 'pending' })
  })

  const LAUNCH_WORKSPACE = '/orca/workspaces/swarm-orca/issue-857-launch'

  function makeHooklessDevinService(sessionModel: string | null) {
    const resolveLaunchSessionModel = vi.fn(() => sessionModel)
    const prepareLaunchWindow = vi.fn(async () => {})
    const service = makeAutoService({
      config: DEVIN_WINDOW_CONFIG,
      launchIdentity: devinLaunchIdentity,
      statusRow: () => null,
      modelResolver: {
        resolveTerminalModel: () => null,
        resolveModelFamily: () => null,
        prepare: async () => {},
        prepareLaunchWindow,
        resolveLaunchSessionModel
      }
    })
    return { service, resolveLaunchSessionModel, prepareLaunchWindow }
  }

  function noteHooklessDevinLaunch(service: AgentQuotaRoutingService, terminalHandle: string) {
    service.autoEvolve.noteAutoEvolveLaunch({
      agent: 'devin',
      profile: 'swe-2-flash',
      modelId: 'swe-2-flash-medium',
      candidateId: 'devin:swe-2-flash',
      poolId: 'devin_pool',
      terminalHandle,
      workingDirectory: LAUNCH_WORKSPACE,
      now: NOW
    })
  }

  it('verifies a devin launch that never reported a hook row (issue #857)', async () => {
    const { service, resolveLaunchSessionModel, prepareLaunchWindow } =
      makeHooklessDevinService('swe-2-flash-medium')
    noteHooklessDevinLaunch(service, 'term_devin_no_hook')

    await service.prepareAutoEvolveLaunchOutcome('term_devin_no_hook')
    expect(prepareLaunchWindow).toHaveBeenCalledWith({
      workingDirectory: LAUNCH_WORKSPACE,
      notBeforeMs: NOW,
      nowMs: expect.any(Number)
    })
    expect(
      service.autoEvolve.recordLaunchOutcome({ terminalHandle: 'term_devin_no_hook', now: NOW })
    ).toEqual({ status: 'verified', poolId: 'devin_pool' })
    expect(resolveLaunchSessionModel).toHaveBeenCalledWith({
      workingDirectory: LAUNCH_WORKSPACE,
      notBeforeMs: NOW,
      nowMs: NOW
    })
  })

  it('keeps a hook-less devin launch pending while the workspace evidence is unresolved', async () => {
    const { service } = makeHooklessDevinService(null)
    noteHooklessDevinLaunch(service, 'term_devin_ambiguous')
    expect(
      service.autoEvolve.recordLaunchOutcome({ terminalHandle: 'term_devin_ambiguous', now: NOW })
    ).toEqual({ status: 'pending' })
  })

  it('refuses a hook-less devin launch whose session model contradicts the pinned one', async () => {
    const { service } = makeHooklessDevinService('swe-1-lite')
    noteHooklessDevinLaunch(service, 'term_devin_wrong_model')
    expect(
      service.autoEvolve.recordLaunchOutcome({ terminalHandle: 'term_devin_wrong_model', now: NOW })
    ).toEqual({
      status: 'mismatch',
      expectedPoolId: 'devin_pool',
      observedPoolId: null
    })
    // The contradiction disables the path for later auto requests, exactly
    // as a contradicting hook row does.
    expect(service.autoEvolve.launchGateSkipReasons().get('devin:swe-2-flash')).toBe(
      'launch_path_disabled'
    )
  })

  it('does not consult workspace evidence when the hook row already names the model', () => {
    const resolveLaunchSessionModel = vi.fn(() => 'swe-2-flash-medium')
    const withRow = makeAutoService({
      config: DEVIN_WINDOW_CONFIG,
      launchIdentity: devinLaunchIdentity,
      statusRow: () => ({ agent: 'devin', model: 'swe-2-flash-medium' }),
      modelResolver: {
        resolveTerminalModel: () => null,
        resolveModelFamily: () => null,
        prepare: async () => {},
        resolveLaunchSessionModel
      }
    })
    noteHooklessDevinLaunch(withRow, 'term_devin_with_row')
    expect(
      withRow.autoEvolve.recordLaunchOutcome({ terminalHandle: 'term_devin_with_row', now: NOW })
    ).toEqual({ status: 'verified', poolId: 'devin_pool' })
    expect(resolveLaunchSessionModel).not.toHaveBeenCalled()
  })

  it('never attributes a hook-less launch of another agent through devin sessions', () => {
    const { service, resolveLaunchSessionModel } = makeHooklessDevinService('swe-2-flash-medium')
    service.autoEvolve.noteAutoEvolveLaunch({
      agent: 'codex',
      profile: 'default',
      modelId: 'gpt-5.2-codex',
      candidateId: 'codex:default',
      poolId: 'codex_pool',
      terminalHandle: 'term_codex_no_hook',
      workingDirectory: LAUNCH_WORKSPACE,
      now: NOW
    })
    expect(
      service.autoEvolve.recordLaunchOutcome({ terminalHandle: 'term_codex_no_hook', now: NOW })
    ).toEqual({ status: 'pending' })
    expect(resolveLaunchSessionModel).not.toHaveBeenCalled()
  })

  it('holds devin window candidates ambiguous when two devin window pools exist', async () => {
    const twoPools = {
      ...DEVIN_WINDOW_CONFIG,
      pools: [
        ...DEVIN_WINDOW_CONFIG.pools,
        {
          ...DEVIN_WINDOW_CONFIG.pools[0],
          poolId: 'devin_pool_b',
          label: 'Devin B'
        }
      ],
      candidates: [
        ...DEVIN_WINDOW_CONFIG.candidates,
        {
          ...DEVIN_WINDOW_CONFIG.candidates[0],
          candidateId: 'devin:pool-b',
          poolId: 'devin_pool_b'
        }
      ]
    }
    const service = makeAutoService({
      config: twoPools,
      launchIdentity: devinLaunchIdentity
    })
    const gates = service.autoEvolve.launchGateSkipReasons()
    expect(gates.get('devin:swe-2-flash')).toBe('launch_pool_ambiguous')
    expect(gates.get('devin:pool-b')).toBe('launch_pool_ambiguous')
  })

  it('verifies each candidate against its own profile so devin siblings can rank', () => {
    // devin_free_models (rate_limit_only + softBudget scope A) and
    // devin_code_plan (the single devin window pool) are different pools with
    // different evidence; both candidates verify against their own profile.
    const config = {
      schemaVersion: 1,
      pools: [
        {
          poolId: 'devin_free',
          label: 'Devin Free',
          kind: 'rate_limit_only',
          costTier: 'free',
          maxConcurrency: 2,
          defaultCooldownSec: 60,
          softBudget: {
            window: 'daily',
            usageProvider: 'devin',
            maxTokens: 1000,
            modelFilter: 'swe-2-flash'
          }
        },
        {
          poolId: 'devin_plan',
          label: 'Devin Plan',
          kind: 'window',
          costTier: 'subscription',
          maxConcurrency: 2,
          defaultCooldownSec: 60,
          softBudget: { window: 'monthly', usageProvider: 'devin', maxTokens: 2000 }
        }
      ],
      candidates: [
        {
          candidateId: 'devin:free-flash',
          agent: 'devin',
          profile: 'swe-2-flash',
          modelId: 'swe-2-flash-medium',
          poolId: 'devin_free',
          enabled: true,
          allowedTaskTiers: ['light', 'standard'],
          taskAffinity: {}
        },
        {
          candidateId: 'devin:plan-neon',
          agent: 'devin',
          profile: 'gemini-4-neon',
          modelId: 'gemini-4-neon-medium',
          poolId: 'devin_plan',
          enabled: true,
          allowedTaskTiers: ['light', 'standard', 'heavy'],
          taskAffinity: {}
        },
        {
          candidateId: 'devin:mystery',
          agent: 'devin',
          profile: 'not-configured',
          modelId: 'mystery-variant',
          poolId: 'devin_free',
          enabled: true,
          allowedTaskTiers: ['light'],
          taskAffinity: {}
        }
      ]
    }
    const service = makeAutoService({
      config,
      launchIdentity: (agent, profile) => {
        if (agent !== 'devin' || !profile) {
          return null
        }
        const variants: Record<string, string> = {
          'swe-2-flash': 'swe-2-flash-medium',
          'gemini-4-neon': 'gemini-4-neon-medium'
        }
        return variants[profile] ? { profile, modelId: variants[profile] } : null
      }
    })
    const gates = service.autoEvolve.launchGateSkipReasons()
    expect(gates.get('devin:free-flash')).toBeUndefined()
    expect(gates.get('devin:plan-neon')).toBeUndefined()
    expect(gates.get('devin:mystery')).toBe('launch_path_unverified')
  })

  it('ranks two verified pi candidates on soft-budget pools and binds the winner', async () => {
    const day = new Date(NOW).toLocaleDateString('en-CA')
    const piRow = (provider: string, model: string, totalTokens: number) => ({
      day,
      model,
      provider,
      projectKey: 'p',
      projectLabel: 'p',
      repoId: null,
      worktreeId: null,
      eventCount: 1,
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      reasoningOutputTokens: 0,
      totalTokens,
      cacheWriteTokens: 0,
      costUsd: 0,
      providerPricedTurns: 0,
      estimatedPricedTurns: 0,
      unpricedTurns: 0
    })
    const pool = (poolId: string, providerFilter: string) => ({
      poolId,
      label: poolId,
      kind: 'rate_limit_only',
      costTier: 'free',
      maxConcurrency: 2,
      defaultCooldownSec: 60,
      softBudget: {
        window: 'daily',
        usageProvider: 'pi',
        maxTokens: 1000,
        providerFilter
      },
      admission: { softBudget: { maxUsedPercent: 90, inFlightTaskPercent: 5 } }
    })
    const candidate = (
      candidateId: string,
      selector: string,
      poolId: string,
      affinity: number
    ) => ({
      candidateId,
      agent: 'pi',
      profile: selector,
      modelId: selector,
      poolId,
      enabled: true,
      allowedTaskTiers: ['light', 'standard'],
      taskAffinity: { standard: affinity }
    })
    const config = {
      schemaVersion: 1,
      pools: [pool('pi_pool_a', 'prov-a'), pool('pi_pool_b', 'prov-b')],
      candidates: [
        candidate('pi:a-model', 'prov-a/model-x', 'pi_pool_a', 80),
        candidate('pi:b-model', 'prov-b/model-y', 'pi_pool_b', 80)
      ]
    }
    const service = makeAutoService({
      config,
      launchIdentity: (agent, profile) =>
        agent === 'pi' && profile ? { profile, modelId: profile } : null,
      piUsageReader: {
        getScanState: () => ({
          enabled: true,
          lastScanCompletedAt: NOW,
          lastScanError: null,
          hasAnyPiData: true
        }),
        getCachedDailyAggregates: () => [
          piRow('prov-a', 'model-x', 100),
          piRow('prov-b', 'model-y', 200)
        ]
      }
    })

    const gates = service.autoEvolve.launchGateSkipReasons()
    expect(gates.get('pi:a-model')).toBeUndefined()
    expect(gates.get('pi:b-model')).toBeUndefined()

    // Equal affinity: pool_a sits at 10% soft-budget use vs pool_b's 20%,
    // so quota ranking picks the cheaper pool.
    const decision = await service.recommend({ mode: 'auto', clientMutationId: 'mut-pi' }, NOW)
    expect(decision.selectedCandidateId).toBe('pi:a-model')
    const bound = await service.takeAutoEvolveRecommendation('mut-pi', NOW)
    expect(bound).toMatchObject({
      agent: 'pi',
      profile: 'prov-a/model-x',
      modelId: 'prov-a/model-x',
      candidateId: 'pi:a-model',
      poolId: 'pi_pool_a'
    })
  })

  it('holds a soft-budget pool whose candidate is outside the measured budget scope', () => {
    const day = new Date(NOW).toLocaleDateString('en-CA')
    const config = {
      schemaVersion: 1,
      pools: [
        {
          poolId: 'pi_pool_a',
          label: 'Pi A',
          kind: 'rate_limit_only',
          costTier: 'free',
          maxConcurrency: 2,
          defaultCooldownSec: 60,
          // The budget measures provider A only; a provider-b candidate would
          // spend a budget nothing observes, so the gate must hold it.
          softBudget: {
            window: 'daily',
            usageProvider: 'pi',
            maxTokens: 1000,
            providerFilter: 'prov-a'
          },
          admission: { softBudget: { maxUsedPercent: 90, inFlightTaskPercent: 5 } }
        }
      ],
      candidates: [
        {
          candidateId: 'pi:b-model',
          agent: 'pi',
          profile: 'prov-b/model-y',
          modelId: 'prov-b/model-y',
          poolId: 'pi_pool_a',
          enabled: true,
          allowedTaskTiers: ['light', 'standard'],
          taskAffinity: {}
        }
      ]
    }
    const service = makeAutoService({
      config,
      launchIdentity: (agent, profile) =>
        agent === 'pi' && profile ? { profile, modelId: profile } : null,
      piUsageReader: {
        getScanState: () => ({
          enabled: true,
          lastScanCompletedAt: NOW,
          lastScanError: null,
          hasAnyPiData: true
        }),
        getCachedDailyAggregates: () => [
          {
            day,
            model: 'model-x',
            provider: 'prov-a',
            projectKey: 'p',
            projectLabel: 'p',
            repoId: null,
            worktreeId: null,
            eventCount: 1,
            inputTokens: 0,
            cachedInputTokens: 0,
            outputTokens: 0,
            reasoningOutputTokens: 0,
            totalTokens: 1,
            cacheWriteTokens: 0,
            costUsd: 0,
            providerPricedTurns: 0,
            estimatedPricedTurns: 0,
            unpricedTurns: 0
          }
        ]
      }
    })
    expect(service.autoEvolve.launchGateSkipReasons().get('pi:b-model')).toBe(
      'launch_pool_ambiguous'
    )
  })

  const AGY_CATALOG: AntigravityModelCatalog = {
    slugs: new Set(['gemini-4-neon-medium', 'gemini-4-neon-high']),
    labelToSlug: new Map([
      ['Gemini 4 Neon (Medium)', 'gemini-4-neon-medium'],
      ['Gemini 4 Neon (High)', 'gemini-4-neon-high']
    ])
  }

  const AGY_POOL = {
    poolId: 'antigravity_code_plan',
    label: 'Antigravity',
    kind: 'window',
    costTier: 'subscription',
    maxConcurrency: 2,
    defaultCooldownSec: 60,
    rateLimitSource: { provider: 'antigravity' },
    admission: {
      windows: [
        { windowMinutes: 300, userReservePercent: 30, taskBufferPercent: 15 },
        { windowMinutes: 10080, userReservePercent: 30, taskBufferPercent: 8 }
      ]
    }
  }

  const agyCandidate = (
    candidateId: string,
    profile: string,
    modelId: string,
    affinity: number
  ) => ({
    candidateId,
    agent: 'antigravity',
    profile,
    modelId,
    poolId: 'antigravity_code_plan',
    enabled: true,
    allowedTaskTiers: ['light', 'standard', 'heavy'],
    taskAffinity: { standard: affinity }
  })

  const AGY_CONFIG = {
    schemaVersion: 1,
    pools: [AGY_POOL],
    candidates: [
      agyCandidate('antigravity:default', 'default', 'gemini-4-neon-medium', 80),
      agyCandidate('antigravity:neon-high', 'gemini-4-neon-high', 'gemini-4-neon-high', 90)
    ]
  }

  function agyLimits(now: number) {
    const limits: ProviderRateLimits = {
      provider: 'antigravity',
      session: {
        usedPercent: 50,
        windowMinutes: 300,
        resetsAt: now + 3_600_000,
        resetDescription: null
      },
      weekly: {
        usedPercent: 50,
        windowMinutes: 10080,
        resetsAt: now + 86_400_000,
        resetDescription: null
      },
      updatedAt: now,
      error: null,
      status: 'ok'
    }
    return createEmptyRateLimitState({ antigravity: limits })
  }

  /** Fixture `~/.gemini/antigravity-cli` root: settings.json model label plus
   *  per-conversation transcript.jsonl files under brain/<id>/. */
  function agyHostFixture(): { root: string; settingsDir: string; dataRoot: string } {
    const root = mkdtempSync(join(tmpdir(), 'agy-host-'))
    const settingsDir = join(root, 'cli')
    mkdirSync(settingsDir, { recursive: true })
    writeFileSync(
      join(settingsDir, 'settings.json'),
      JSON.stringify({ model: 'Gemini 4 Neon (Medium)' })
    )
    return { root, settingsDir, dataRoot: join(root, 'data') }
  }

  function writeAgyTranscript(dataRoot: string, conversationId: string, model: string): void {
    const logsDir = join(dataRoot, 'brain', conversationId, '.system_generated', 'logs')
    mkdirSync(logsDir, { recursive: true })
    writeFileSync(
      join(logsDir, 'transcript.jsonl'),
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'hi' }),
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', model })
      ].join('\n')
    )
  }

  function agyLaunchIdentity(settingsDir: string) {
    return (agent: string, profile?: string, catalog?: AntigravityModelCatalog | null) =>
      agent === 'antigravity'
        ? readAutoEvolveLaunchIdentity(
            'antigravity',
            profile,
            { antigravityDir: settingsDir },
            catalog ?? null
          )
        : null
  }

  it('warms the agy catalog and ranks verified antigravity candidates', async () => {
    const { root, settingsDir } = agyHostFixture()
    try {
      const prepare = vi.fn(async () => {})
      const service = makeAutoService({
        config: AGY_CONFIG,
        launchIdentity: agyLaunchIdentity(settingsDir),
        rateLimits: () => agyLimits(NOW),
        antigravityCatalog: { prepare, getCatalog: () => AGY_CATALOG }
      })
      const gates = service.autoEvolve.launchGateSkipReasons()
      expect(gates.get('antigravity:default')).toBeUndefined()
      expect(gates.get('antigravity:neon-high')).toBeUndefined()

      const decision = await service.recommend({ mode: 'auto', clientMutationId: 'mut-agy' }, NOW)
      expect(prepare).toHaveBeenCalled()
      // Equal quota: the higher-affinity named slug wins over the default row.
      expect(decision.selectedCandidateId).toBe('antigravity:neon-high')
      const bound = await service.takeAutoEvolveRecommendation('mut-agy', NOW)
      expect(bound).toMatchObject({
        agent: 'antigravity',
        profile: 'gemini-4-neon-high',
        modelId: 'gemini-4-neon-high',
        candidateId: 'antigravity:neon-high',
        poolId: 'antigravity_code_plan'
      })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('keeps antigravity candidates gated when the catalog never warms', async () => {
    const { root, settingsDir } = agyHostFixture()
    try {
      const service = makeAutoService({
        config: AGY_CONFIG,
        launchIdentity: agyLaunchIdentity(settingsDir),
        rateLimits: () => agyLimits(NOW)
        // no antigravityCatalog dep: getCatalog() is always null
      })
      await service.recommend({ mode: 'auto' }, NOW)
      const gates = service.autoEvolve.launchGateSkipReasons()
      expect(gates.get('antigravity:default')).toBe('launch_path_unverified')
      expect(gates.get('antigravity:neon-high')).toBe('launch_path_unverified')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('verifies an antigravity launch outcome through the conversation transcript', async () => {
    const { root, settingsDir, dataRoot } = agyHostFixture()
    writeAgyTranscript(dataRoot, 'conv-ok', 'gemini-4-neon-medium')
    writeAgyTranscript(dataRoot, 'conv-bad', 'gemini-4-neon-high')
    vi.stubEnv('ANTIGRAVITY_DATA_DIR', dataRoot)
    const conversations: Record<string, string> = {
      term_agy_ok: 'conv-ok',
      term_agy_bad: 'conv-bad'
    }
    try {
      const service = makeAutoService({
        config: {
          ...AGY_CONFIG,
          candidates: [AGY_CONFIG.candidates[0]]
        },
        launchIdentity: agyLaunchIdentity(settingsDir),
        rateLimits: () => agyLimits(NOW),
        statusRow: (terminalHandle) => {
          const conversationId = conversations[terminalHandle]
          return conversationId ? { agent: 'antigravity', providerSessionId: conversationId } : null
        },
        antigravityCatalog: {
          prepare: async () => {},
          getCatalog: () => AGY_CATALOG
        }
      })
      const note = (terminalHandle: string) =>
        service.autoEvolve.noteAutoEvolveLaunch({
          agent: 'antigravity',
          profile: 'default',
          modelId: 'gemini-4-neon-medium',
          candidateId: 'antigravity:default',
          poolId: 'antigravity_code_plan',
          terminalHandle
        })
      note('term_agy_ok')
      await service.prepareAutoEvolveLaunchOutcome('term_agy_ok')
      expect(service.autoEvolve.recordLaunchOutcome({ terminalHandle: 'term_agy_ok' })).toEqual({
        status: 'verified',
        poolId: 'antigravity_code_plan'
      })

      // A transcript reporting a different slug is a real contradiction:
      // mismatch, and the path is disabled for every later auto request.
      note('term_agy_bad')
      await service.prepareAutoEvolveLaunchOutcome('term_agy_bad')
      expect(service.autoEvolve.recordLaunchOutcome({ terminalHandle: 'term_agy_bad' })).toEqual({
        status: 'mismatch',
        expectedPoolId: 'antigravity_code_plan',
        observedPoolId: null
      })
      expect(service.autoEvolve.launchGateSkipReasons().get('antigravity:default')).toBe(
        'launch_path_disabled'
      )
    } finally {
      vi.unstubAllEnvs()
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('AgentQuotaRoutingService auto live-quota freshness refresh (issue #376)', () => {
  const NOW = 1_800_000_000_000
  const STALE_OBSERVED_AT = NOW - 10 * 60_000
  let userDataDir: string | null = null

  afterEach(() => {
    if (userDataDir) {
      rmSync(userDataDir, { recursive: true, force: true })
      userDataDir = null
    }
  })

  const DEVIN_WINDOW_CONFIG = {
    schemaVersion: 1,
    pools: [
      {
        poolId: 'devin_plan',
        label: 'Devin Plan',
        kind: 'window',
        costTier: 'subscription',
        maxConcurrency: 2,
        defaultCooldownSec: 60
      }
    ],
    candidates: [
      {
        candidateId: 'devin:plan-flash',
        agent: 'devin',
        profile: 'swe-2-flash',
        poolId: 'devin_plan',
        enabled: true,
        allowedTaskTiers: ['light', 'standard'],
        taskAffinity: { standard: 80 }
      }
    ]
  }

  const PROBE_WINDOWS = {
    primaryWindow: {
      usedPercent: 35,
      windowMinutes: 1_440,
      resetsAt: NOW + 3_600_000,
      provenance: 'explicit' as const
    },
    secondaryWindow: {
      usedPercent: 45,
      windowMinutes: 10_080,
      resetsAt: NOW + 86_400_000,
      provenance: 'explicit' as const
    }
  }

  function makeService(options: {
    config?: unknown
    rateLimits?: () => ReturnType<typeof autoLimits>
    refreshRateLimits?: () => Promise<void>
    probeDevinQuotaWindows?: (signal: AbortSignal) => Promise<typeof PROBE_WINDOWS | null>
  }) {
    userDataDir = mkdtempSync(join(tmpdir(), 'quota-routing-'))
    writeFileSync(
      join(userDataDir, 'agent-quota-routing.json'),
      JSON.stringify(options.config ?? AUTO_CONFIG)
    )
    return new AgentQuotaRoutingService({
      userDataDir,
      getRateLimitState: options.rateLimits ?? (() => autoLimits(STALE_OBSERVED_AT)),
      getPoolActivityEvidence: () => ({
        byPool: new Map(),
        poolsWithUnattributedRows: new Set()
      }),
      readDefaultLaunchIdentity: () => ({ profile: 'default', modelId: 'gpt-5.2-codex' }),
      refreshRateLimits: options.refreshRateLimits,
      probeDevinQuotaWindows: options.probeDevinQuotaWindows
    })
  }

  it('refreshes a stale live_quota observation before ranking auto', async () => {
    let sampleAt = STALE_OBSERVED_AT
    const refreshRateLimits = vi.fn(async () => {
      sampleAt = NOW
    })
    const service = makeService({
      rateLimits: () => autoLimits(sampleAt),
      refreshRateLimits
    })

    const decision = await service.recommend({ mode: 'auto' }, NOW)

    expect(refreshRateLimits).toHaveBeenCalledTimes(1)
    const snapshot = decision.poolSnapshots.codex_pool
    expect(snapshot?.source).toBe('live_quota')
    expect(snapshot?.observedAt).toBe(NOW)
    expect(snapshot?.isStale).toBe(false)
    expect(snapshot?.admission).toMatchObject({ status: 'admitted' })
    expect(decision.selectedCandidateId).toBe('codex:default')
  })

  it('does not refresh for advisory reads and keeps the loose staleness bound', async () => {
    const refreshRateLimits = vi.fn(async () => {})
    const service = makeService({ refreshRateLimits })

    const decision = await service.recommend({}, NOW)

    expect(refreshRateLimits).not.toHaveBeenCalled()
    const snapshot = decision.poolSnapshots.codex_pool
    expect(snapshot?.source).toBe('live_quota')
    expect(snapshot?.isStale).toBe(false)
  })

  it('merges concurrent auto reads into a single refresh', async () => {
    let sampleAt = STALE_OBSERVED_AT
    const resolvers: (() => void)[] = []
    const refreshRateLimits = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolvers.push(resolve)
        })
    )
    const service = makeService({
      rateLimits: () => autoLimits(sampleAt),
      refreshRateLimits
    })

    const first = service.recommend({ mode: 'auto' }, NOW)
    const second = service.recommend({ mode: 'auto' }, NOW)
    await vi.waitFor(() => expect(refreshRateLimits).toHaveBeenCalledTimes(1))
    sampleAt = NOW
    resolvers[0]?.()
    const [firstDecision, secondDecision] = await Promise.all([first, second])

    expect(refreshRateLimits).toHaveBeenCalledTimes(1)
    for (const decision of [firstDecision, secondDecision]) {
      expect(decision.poolSnapshots.codex_pool?.observedAt).toBe(NOW)
      expect(decision.poolSnapshots.codex_pool?.isStale).toBe(false)
    }
  })

  it('keeps the stale observation and backs off after a failed refresh', async () => {
    // A resolved cycle that recorded a provider error leaves updatedAt stale.
    const refreshRateLimits = vi.fn(async () => {})
    const service = makeService({ refreshRateLimits })

    const first = await service.recommend({ mode: 'auto' }, NOW)
    expect(refreshRateLimits).toHaveBeenCalledTimes(1)
    const staleSnapshot = first.poolSnapshots.codex_pool
    expect(staleSnapshot?.source).toBe('live_quota')
    expect(staleSnapshot?.observedAt).toBe(STALE_OBSERVED_AT)
    expect(staleSnapshot?.isStale).toBe(true)
    expect(staleSnapshot?.admission).toMatchObject({ status: 'held', reason: 'window_stale' })

    // Inside the failure backoff the read does not retry the refresh.
    await service.recommend({ mode: 'auto' }, NOW + 61_000)
    expect(refreshRateLimits).toHaveBeenCalledTimes(1)

    // Past the backoff a new auto read may refresh again — still fail-closed.
    const retry = await service.recommend({ mode: 'auto' }, NOW + 6 * 60_000)
    expect(refreshRateLimits).toHaveBeenCalledTimes(2)
    expect(retry.poolSnapshots.codex_pool?.observedAt).toBe(STALE_OBSERVED_AT)
    expect(retry.poolSnapshots.codex_pool?.isStale).toBe(true)
  })

  it('refreshes a stale Devin window pool through the merged quota probe', async () => {
    const resolvers: ((value: typeof PROBE_WINDOWS) => void)[] = []
    const probe = vi.fn(
      () =>
        new Promise<typeof PROBE_WINDOWS>((resolve) => {
          resolvers.push(resolve)
        })
    )
    const service = makeService({
      config: DEVIN_WINDOW_CONFIG,
      probeDevinQuotaWindows: probe
    })
    service.recordObservedWindow(
      'devin_plan',
      {
        primaryWindow: {
          usedPercent: 35,
          windowMinutes: 1_440,
          resetsAt: NOW + 3_600_000,
          provenance: 'explicit'
        }
      },
      STALE_OBSERVED_AT
    )

    const decisionPromise = service.recommend({ mode: 'auto' }, NOW)
    // The read kick and the freshness refresh merge into one probe run.
    await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(1))
    resolvers[0]?.(PROBE_WINDOWS)
    const decision = await decisionPromise

    const snapshot = decision.poolSnapshots.devin_plan
    expect(snapshot?.source).toBe('live_quota')
    expect(snapshot?.observedAt).toBe(NOW)
    expect(snapshot?.isStale).toBe(false)
  })

  it('backs off a failed Devin probe even when the provider refresh succeeds', async () => {
    let sampleAt = STALE_OBSERVED_AT
    const refreshRateLimits = vi.fn(async () => {
      sampleAt = NOW
    })
    const probe = vi.fn(async () => null)
    const service = makeService({
      config: {
        schemaVersion: 1,
        pools: [...AUTO_CONFIG.pools, ...DEVIN_WINDOW_CONFIG.pools],
        candidates: [...AUTO_CONFIG.candidates, ...DEVIN_WINDOW_CONFIG.candidates]
      },
      rateLimits: () => autoLimits(sampleAt),
      refreshRateLimits,
      probeDevinQuotaWindows: probe
    })
    service.recordObservedWindow(
      'devin_plan',
      {
        primaryWindow: {
          usedPercent: 35,
          windowMinutes: 1_440,
          resetsAt: NOW + 3_600_000,
          provenance: 'explicit'
        }
      },
      STALE_OBSERVED_AT
    )

    const first = await service.recommend({ mode: 'auto' }, NOW)
    expect(first.poolSnapshots.codex_pool?.isStale).toBe(false)
    expect(first.poolSnapshots.devin_plan?.isStale).toBe(true)

    await service.recommend({ mode: 'auto' }, NOW + 61_000)
    expect(probe).toHaveBeenCalledTimes(1)
  })

  it('ranks against post-refresh time when now is not pinned (issue #406)', async () => {
    const refreshedAt = NOW + 5_000
    let sampleAt = STALE_OBSERVED_AT
    let nowMs = NOW
    const dateNow = vi.spyOn(Date, 'now').mockImplementation(() => nowMs)
    const refreshRateLimits = vi.fn(async () => {
      // The provider refresh takes seconds: the wall clock and the new
      // observation both land after the read's entry instant.
      nowMs = refreshedAt
      sampleAt = refreshedAt
    })
    const service = makeService({
      rateLimits: () => autoLimits(sampleAt),
      refreshRateLimits
    })

    try {
      const first = await service.recommend({ mode: 'auto' })
      const snapshot = first.poolSnapshots.codex_pool
      expect(refreshRateLimits).toHaveBeenCalledTimes(1)
      expect(snapshot?.observedAt).toBe(refreshedAt)
      expect(snapshot?.admission).toMatchObject({ status: 'admitted' })
      expect(first.selectedCandidateId).toBe('codex:default')
      expect(first.decidedAt).toBe(refreshedAt)

      const second = await service.recommend({ mode: 'auto' })
      expect(second.selectedCandidateId).toBe(first.selectedCandidateId)
      expect(second.rankedCandidates.map((row) => row.candidateId)).toEqual(
        first.rankedCandidates.map((row) => row.candidateId)
      )
    } finally {
      dateNow.mockRestore()
    }
  })
})

describe('AgentQuotaRoutingService auto soft-budget midnight refresh (issue #377)', () => {
  const YESTERDAY_SCAN = new Date(2026, 11, 19, 23, 55, 0).getTime()
  const AFTER_MIDNIGHT = new Date(2026, 11, 20, 0, 1, 0).getTime()
  const SOFT_DAILY_CONFIG = {
    schemaVersion: 1,
    pools: [
      {
        poolId: 'devin_free_models',
        label: 'Devin Free',
        kind: 'rate_limit_only',
        costTier: 'free',
        maxConcurrency: 2,
        defaultCooldownSec: 60,
        softBudget: {
          window: 'daily',
          usageProvider: 'devin',
          maxTokens: 1_000_000
        },
        admission: { softBudget: { maxUsedPercent: 90, inFlightTaskPercent: 5 } }
      }
    ],
    candidates: [
      {
        candidateId: 'devin:free-flash',
        agent: 'devin',
        profile: 'swe-2-flash',
        modelId: 'swe-2-flash',
        poolId: 'devin_free_models',
        enabled: true,
        allowedTaskTiers: ['light', 'standard'],
        taskAffinity: { standard: 80 }
      }
    ]
  }

  let userDataDir: string | null = null

  afterEach(() => {
    if (userDataDir) {
      rmSync(userDataDir, { recursive: true, force: true })
      userDataDir = null
    }
  })

  it('refreshes yesterday stale daily soft-budget scan after midnight and admits 0% used', async () => {
    userDataDir = mkdtempSync(join(tmpdir(), 'quota-routing-'))
    writeFileSync(join(userDataDir, 'agent-quota-routing.json'), JSON.stringify(SOFT_DAILY_CONFIG))
    let lastScanCompletedAt = YESTERDAY_SCAN
    const refresh = vi.fn(async (force?: boolean) => {
      if (force) {
        lastScanCompletedAt = AFTER_MIDNIGHT
      }
    })
    const service = new AgentQuotaRoutingService({
      userDataDir,
      getPoolActivityEvidence: () => ({
        byPool: new Map(),
        poolsWithUnattributedRows: new Set()
      }),
      readDefaultLaunchIdentity: () => ({ profile: 'swe-2-flash', modelId: 'swe-2-flash' }),
      getDevinUsageReader: () => ({
        getScanState: () => ({
          enabled: true,
          lastScanCompletedAt,
          lastScanError: null,
          hasAnyData: true
        }),
        getCachedDailyAggregates: () => [
          { day: '2026-12-19', model: 'swe-2-flash', eventCount: 3, totalTokens: 200_000 }
        ],
        refresh
      })
    })

    const decision = await service.recommend({ mode: 'auto' }, AFTER_MIDNIGHT)
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(refresh).toHaveBeenCalledWith(true)
    const snapshot = decision.poolSnapshots.devin_free_models
    expect(snapshot?.source).toBe('local_budget')
    expect(snapshot?.localBudgetUsedPercent).toBe(0)
    expect(snapshot?.localBudgetFreshness).toBe('fresh')
    expect(snapshot?.admission).toEqual({ status: 'admitted' })
    expect(decision.selectedCandidateId).toBe('devin:free-flash')
  })

  it('uses verified Devin launches for constrained ranking, quota projection and final admission', async () => {
    userDataDir = mkdtempSync(join(tmpdir(), 'quota-routing-'))
    const file = join(userDataDir, 'agent-quota-routing.json')
    writeFileSync(file, JSON.stringify(SOFT_DAILY_CONFIG))
    const now = AFTER_MIDNIGHT
    const poolId = 'devin_free_models'
    const candidateId = 'devin:free-flash'
    const model = 'swe-2-flash'
    const row = (terminalHandle: string): AgentStatusIpcPayload => ({
      terminalHandle,
      paneKey: `pane-${terminalHandle}`,
      connectionId: null,
      agentType: 'devin',
      state: 'working',
      model,
      prompt: '',
      receivedAt: now,
      stateStartedAt: now
    })
    const terminals: AgentStatusIpcPayload[] = []
    let tokens = 200_000
    let inputAt: number | null = null
    const service: AgentQuotaRoutingService = new AgentQuotaRoutingService({
      userDataDir,
      getRateLimitState: () => autoLimits(now),
      getActiveAgentTerminals: () => collectActiveAgentTerminals(terminals),
      findAgentStatusRow: (handle) => findAgentStatusRowForHandle(terminals, handle, null),
      readDefaultLaunchIdentity: (agent) =>
        agent === 'devin'
          ? { profile: model, modelId: model }
          : { profile: 'default', modelId: 'gpt-5.2-codex' },
      getPoolActivityEvidence: () =>
        collectPoolActivityEvidence({
          getStatusRows: () => terminals,
          getCandidates: () => service.getCandidates(),
          isAutoEvolveRow: (status) =>
            service.autoEvolve.isAutoEvolveLaunchHandle(status.terminalHandle),
          getLivePtyIdForPaneKey: (paneKey) => paneKey,
          getLastDrivingInputAt: () => inputAt,
          getLastOutputAt: () => null
        }),
      getDevinUsageReader: () => ({
        getScanState: () => ({
          enabled: true,
          lastScanCompletedAt: now,
          lastScanError: null,
          hasAnyData: true
        }),
        getCachedDailyAggregates: () => [
          { day: '2026-12-20', model, eventCount: 1, totalTokens: tokens }
        ]
      })
    })
    const first = { clientMutationId: 'first', terminalHandle: 'term-1' }
    const second = { clientMutationId: 'second', terminalHandle: 'term-2' }
    const options = { mode: 'auto' as const }
    const constrained = { ...options, autoEvolvePoolConstraint: { poolId, launches: [first] } }

    await service.recommend({ ...options, clientMutationId: first.clientMutationId }, now)
    const bound = await service.takeAutoEvolveRecommendation(first.clientMutationId, now)
    if (!bound) {
      throw new Error('Expected the first launch to be admitted')
    }
    terminals.push(row(first.terminalHandle))
    service.autoEvolve.noteAutoEvolveLaunch({ ...bound, terminalHandle: first.terminalHandle })
    expect((await service.recommend(constrained, now)).selectedCandidateId).toBeNull()
    expect(service.autoEvolve.recordLaunchOutcome(first)).toMatchObject({ status: 'verified' })

    writeFileSync(
      file,
      JSON.stringify({
        ...SOFT_DAILY_CONFIG,
        pools: [...SOFT_DAILY_CONFIG.pools, ...AUTO_CONFIG.pools],
        candidates: [...SOFT_DAILY_CONFIG.candidates, ...AUTO_CONFIG.candidates]
      })
    )
    service.reloadConfig()
    const qualified = await service.recommend(constrained, now)
    expect(qualified.selectedCandidateId).toBe(candidateId)
    expect(
      qualified.rankedCandidates.find((candidate) => candidate.poolId === 'codex_pool')?.skipReasons
    ).toContain('auto_evolve_pool_excluded')
    expect(qualified.poolSnapshots[poolId]).toMatchObject({
      activeInFlight: 1,
      autoEvolveInFlight: [first],
      localBudgetProjectedUsedPercent: 25
    })
    expect(
      (await service.recommend({ ...constrained, taskTier: 'heavy' }, now)).selectedCandidateId
    ).toBeNull()

    // A changed budget after binding cannot pass the create-side check.
    await service.recommend({ ...constrained, clientMutationId: 'too-expensive' }, now)
    tokens = 860_000
    expect(await service.takeAutoEvolveRecommendation('too-expensive', now)).toBeNull()
    expect(
      (await service.recommend(constrained, now)).poolSnapshots[poolId]?.admission
    ).toMatchObject({ status: 'held', reason: 'soft_budget_exhausted' })
    tokens = 200_000

    // Equal counts with a different terminal must never provide a proof.
    terminals[0] = row('external')
    const external = (await service.recommend(constrained, now)).poolSnapshots[poolId]
    expect(external?.autoEvolveInFlight).toBeUndefined()
    expect(external?.autoEvolveInFlightFailure).toMatchObject({ reason: 'launch_pty_missing' })
    terminals[0] = row(first.terminalHandle)
    inputAt = now
    expect(
      (await service.recommend(constrained, now)).poolSnapshots[poolId]?.admission
    ).toMatchObject({ status: 'held', reason: 'manual_activity' })
    const cooldown = now + MANUAL_INPUT_PENDING_MS + 1
    expect(
      (await service.recommend(constrained, cooldown)).poolSnapshots[poolId]?.admission
    ).toMatchObject({ status: 'held', reason: 'manual_cooldown' })

    const quiet = cooldown + MANUAL_IDLE_COOLDOWN_MS
    const competing = ['second', 'third']
    for (const clientMutationId of competing) {
      expect(
        (await service.recommend({ ...constrained, clientMutationId }, quiet)).selectedCandidateId
      ).toBe(candidateId)
    }
    const next = await service.takeAutoEvolveRecommendation(second.clientMutationId, quiet)
    if (!next) {
      throw new Error('Expected the second launch to be admitted')
    }
    expect(await service.takeAutoEvolveRecommendation('third', quiet)).toBeNull()
    terminals.push(row(second.terminalHandle))
    service.autoEvolve.noteAutoEvolveLaunch({ ...next, terminalHandle: second.terminalHandle })
    expect(service.autoEvolve.recordLaunchOutcome(second)).toMatchObject({ status: 'verified' })
    const full = await service.recommend(
      {
        ...options,
        autoEvolvePoolConstraint: { poolId, launches: [first, second] }
      },
      quiet
    )
    expect(full.poolSnapshots[poolId]?.activeInFlight).toBe(2)
    expect(
      full.rankedCandidates.find((candidate) => candidate.candidateId === candidateId)?.skipReasons
    ).toContain('pool_concurrency_full')
    expect(full.selectedCandidateId).toBeNull()
  })

  it('verifies same-pool Devin in-flight launches when HTTP-hook rows omit terminalHandle (issue #795)', async () => {
    userDataDir = mkdtempSync(join(tmpdir(), 'quota-routing-'))
    writeFileSync(join(userDataDir, 'agent-quota-routing.json'), JSON.stringify(SOFT_DAILY_CONFIG))
    const now = AFTER_MIDNIGHT
    const poolId = 'devin_free_models'
    const candidateId = 'devin:free-flash'
    const model = 'swe-2-flash'
    const handleByPane = new Map<string, string>()
    const paneByHandle = new Map<string, string>()
    const terminals: AgentStatusIpcPayload[] = []
    const service: AgentQuotaRoutingService = new AgentQuotaRoutingService({
      userDataDir,
      getActiveAgentTerminals: () =>
        collectActiveAgentTerminals(terminals, (paneKey) => handleByPane.get(paneKey)),
      findAgentStatusRow: (handle) =>
        findAgentStatusRowForHandle(terminals, handle, paneByHandle.get(handle) ?? null),
      readDefaultLaunchIdentity: () => ({ profile: model, modelId: model }),
      getPoolActivityEvidence: () =>
        collectPoolActivityEvidence({
          getStatusRows: () => terminals,
          getCandidates: () => service.getCandidates(),
          isAutoEvolveRow: (status) =>
            service.autoEvolve.isAutoEvolveLaunchHandle(status.terminalHandle),
          getLivePtyIdForPaneKey: (paneKey) =>
            handleByPane.has(paneKey) ? `pty-${paneKey}` : null,
          getTerminalHandleForPaneKey: (paneKey) => handleByPane.get(paneKey),
          getLastDrivingInputAt: () => null,
          getLastOutputAt: () => null
        }),
      getDevinUsageReader: () => ({
        getScanState: () => ({
          enabled: true,
          lastScanCompletedAt: now,
          lastScanError: null,
          hasAnyData: true
        }),
        getCachedDailyAggregates: () => [
          { day: '2026-12-20', model, eventCount: 1, totalTokens: 200_000 }
        ]
      })
    })
    const first = { clientMutationId: 'first', terminalHandle: 'term-1' }
    await service.recommend({ mode: 'auto', clientMutationId: first.clientMutationId }, now)
    const bound = await service.takeAutoEvolveRecommendation(first.clientMutationId, now)
    if (!bound) {
      throw new Error('Expected the first launch to be admitted')
    }
    handleByPane.set('pane-term-1', first.terminalHandle)
    paneByHandle.set(first.terminalHandle, 'pane-term-1')
    terminals.push({
      paneKey: 'pane-term-1',
      connectionId: null,
      agentType: 'devin',
      state: 'working',
      model,
      prompt: '',
      receivedAt: now,
      stateStartedAt: now
    })
    service.autoEvolve.noteAutoEvolveLaunch({ ...bound, terminalHandle: first.terminalHandle })
    expect(service.autoEvolve.recordLaunchOutcome(first)).toMatchObject({ status: 'verified' })

    const decision = await service.recommend(
      { mode: 'auto', autoEvolvePoolConstraint: { poolId, launches: [first] } },
      now
    )
    expect(decision.selectedCandidateId).toBe(candidateId)
    expect(decision.poolSnapshots[poolId]).toMatchObject({
      activeInFlight: 1,
      autoEvolveInFlight: [first],
      admission: { status: 'admitted' }
    })
  })

  it('stays fail-closed with quota_unobserved and backs off when midnight soft-budget refresh fails', async () => {
    userDataDir = mkdtempSync(join(tmpdir(), 'quota-routing-'))
    writeFileSync(join(userDataDir, 'agent-quota-routing.json'), JSON.stringify(SOFT_DAILY_CONFIG))
    let lastScanError: string | null = null
    const refresh = vi.fn(async () => {
      lastScanError = 'disk read error'
      throw new Error('disk read error')
    })
    const service = new AgentQuotaRoutingService({
      userDataDir,
      getPoolActivityEvidence: () => ({
        byPool: new Map(),
        poolsWithUnattributedRows: new Set()
      }),
      readDefaultLaunchIdentity: () => ({ profile: 'swe-2-flash', modelId: 'swe-2-flash' }),
      getDevinUsageReader: () => ({
        getScanState: () => ({
          enabled: true,
          lastScanCompletedAt: YESTERDAY_SCAN,
          lastScanError,
          hasAnyData: true
        }),
        getCachedDailyAggregates: () => [
          { day: '2026-12-19', model: 'swe-2-flash', eventCount: 3, totalTokens: 200_000 }
        ],
        refresh
      })
    })

    const first = await service.recommend({ mode: 'auto' }, AFTER_MIDNIGHT)
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(first.poolSnapshots.devin_free_models?.source).toBe('unknown')
    expect(first.poolSnapshots.devin_free_models?.admission).toMatchObject({
      status: 'held',
      reason: 'quota_unobserved'
    })
    expect(first.selectedCandidateId).toBeNull()

    await service.recommend({ mode: 'auto' }, AFTER_MIDNIGHT + 61_000)
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('calls a class-based pi usage reader refresh with its receiver bound', async () => {
    userDataDir = mkdtempSync(join(tmpdir(), 'quota-routing-'))
    writeFileSync(
      join(userDataDir, 'agent-quota-routing.json'),
      JSON.stringify({
        schemaVersion: 1,
        pools: [
          {
            poolId: 'pi_daily',
            label: 'Pi Daily',
            kind: 'rate_limit_only',
            costTier: 'free',
            maxConcurrency: 2,
            defaultCooldownSec: 60,
            softBudget: { window: 'daily', usageProvider: 'pi', maxTokens: 1_000_000 },
            admission: { softBudget: { maxUsedPercent: 90, inFlightTaskPercent: 5 } }
          }
        ],
        candidates: [
          {
            candidateId: 'pi:model-x',
            agent: 'pi',
            profile: 'model-x',
            modelId: 'model-x',
            poolId: 'pi_daily',
            enabled: true,
            allowedTaskTiers: ['light', 'standard'],
            taskAffinity: { standard: 80 }
          }
        ]
      })
    )
    class ClassReader {
      lastScanCompletedAt = YESTERDAY_SCAN
      refreshCalls = 0
      async refresh(force?: boolean): Promise<void> {
        this.refreshCalls += 1
        if (force) {
          this.lastScanCompletedAt = AFTER_MIDNIGHT
        }
      }
      getScanState() {
        return {
          enabled: true,
          lastScanCompletedAt: this.lastScanCompletedAt,
          lastScanError: null,
          hasAnyPiData: true
        }
      }
      getCachedDailyAggregates() {
        return [
          {
            day: '2026-12-19',
            model: 'model-x',
            projectKey: 'proj',
            projectLabel: 'proj',
            repoId: null,
            worktreeId: null,
            eventCount: 2,
            inputTokens: 80,
            cachedInputTokens: 0,
            cacheWriteTokens: 0,
            outputTokens: 20,
            reasoningOutputTokens: 0,
            totalTokens: 100,
            costUsd: 1,
            providerPricedTurns: 2,
            estimatedPricedTurns: 0,
            unpricedTurns: 0
          }
        ]
      }
    }
    const reader = new ClassReader()
    const service = new AgentQuotaRoutingService({
      userDataDir,
      getPoolActivityEvidence: () => ({
        byPool: new Map(),
        poolsWithUnattributedRows: new Set()
      }),
      readDefaultLaunchIdentity: () => ({ profile: 'model-x', modelId: 'model-x' }),
      getPiUsageReader: () => reader
    })

    const decision = await service.recommend({ mode: 'auto' }, AFTER_MIDNIGHT)
    expect(reader.refreshCalls).toBe(1)
    expect(decision.poolSnapshots.pi_daily?.source).toBe('local_budget')
    expect(decision.poolSnapshots.pi_daily?.localBudgetUsedPercent).toBe(0)
    expect(decision.poolSnapshots.pi_daily?.localBudgetFreshness).toBe('fresh')
    expect(decision.poolSnapshots.pi_daily?.admission).toEqual({ status: 'admitted' })
  })
})
