import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentModelResolver } from './agent-model-resolver'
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
    expect(reloaded.candidates.map((candidate) => candidate.candidateId)).toEqual([
      'codex:default'
    ])
    expect(getActiveAgentTerminals).not.toHaveBeenCalled()
    expect(prepare).not.toHaveBeenCalled()
  })
})
