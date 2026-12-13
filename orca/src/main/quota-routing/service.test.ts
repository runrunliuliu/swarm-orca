import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentModelResolver } from './agent-model-resolver'
import type { ProviderRateLimits } from '../../shared/rate-limit-types'
import { createEmptyRateLimitState } from '../../shared/rate-limit-state-factory'
import type { ActiveAgentTerminal } from './pool-state-aggregator'
import { AgentQuotaRoutingService } from './service'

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

  const AUTO_CONFIG = {
    schemaVersion: 1,
    pools: [
      {
        poolId: 'codex_pool',
        label: 'Codex',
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
      }
    ],
    candidates: [
      {
        candidateId: 'codex:default',
        agent: 'codex',
        profile: 'default',
        modelId: 'gpt-5.2-codex',
        poolId: 'codex_pool',
        enabled: true,
        allowedTaskTiers: ['light', 'standard', 'heavy'],
        taskAffinity: {}
      }
    ]
  }

  const codexLimits: ProviderRateLimits = {
    provider: 'codex',
    session: {
      usedPercent: 50,
      windowMinutes: 300,
      resetsAt: NOW + 3_600_000,
      resetDescription: null
    },
    weekly: {
      usedPercent: 50,
      windowMinutes: 10080,
      resetsAt: NOW + 86_400_000,
      resetDescription: null
    },
    updatedAt: NOW,
    error: null,
    status: 'ok'
  }

  const limits = () => createEmptyRateLimitState({ codex: codexLimits })

  function makeAutoService(
    overrides: {
      config?: unknown
      defaultModel?: () => string | null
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
      readDefaultLaunchIdentity: (agent) =>
        agent === 'codex'
          ? {
              profile: 'default',
              modelId: overrides.defaultModel ? overrides.defaultModel() : 'gpt-5.2-codex'
            }
          : null,
      findAgentStatusRow: overrides.statusRow
    })
  }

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
})
