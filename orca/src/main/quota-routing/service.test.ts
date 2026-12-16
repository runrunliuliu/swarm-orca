import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentModelResolver } from './agent-model-resolver'
import { AUTO_CONFIG, autoLimits } from './auto-admission-fixture'
import type { ActiveAgentTerminal } from './pool-state-aggregator'
import { AgentQuotaRoutingService } from './service'
import { findAgentStatusRowForHandle } from './auto-evolve-launches'
import { readCodexDefaultLaunchIdentity } from './codex-routing-profiles'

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
      defaultModel?: () => string | null
      launchIdentity?: (
        agent: string,
        profile?: string
      ) => { profile: string; modelId: string | null } | null
      statusRow?: () => { agent: string | null; model: string | null } | null
    } = {}
  ) {
    userDataDir = mkdtempSync(join(tmpdir(), 'quota-routing-'))
    writeFileSync(
      join(userDataDir, 'agent-quota-routing.json'),
      JSON.stringify(overrides.config ?? AUTO_CONFIG)
    )
    return new AgentQuotaRoutingService({
      userDataDir,
      getRateLimitState: limits,
      getPoolActivityEvidence: () => ({
        byPool: new Map(),
        poolsWithUnattributedRows: new Set()
      }),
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
      findAgentStatusRow: overrides.statusRow
    })
  }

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
    ).toEqual({ agent: 'codex', model: 'gpt-6.2-sol' })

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
})
