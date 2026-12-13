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

describe('AgentQuotaRoutingService ingestTerminalOutput attribution', () => {
  const NOW = 1_800_000_000_000
  let userDataDir: string | null = null

  afterEach(() => {
    if (userDataDir) {
      rmSync(userDataDir, { recursive: true, force: true })
      userDataDir = null
    }
  })

  const PANEL = [
    'Daily   ■■■ 50% used · resets in 2h 10m',
    'Weekly  ■■■ 77% used · resets in 2h 10m'
  ].join('\n')

  function devinTerminal(sessionId: string): ActiveAgentTerminal {
    return {
      agent: 'devin',
      profile: 'swe-2-flash',
      providerSessionId: sessionId,
      connectionId: null
    }
  }

  function makeWindowService(getPtyAgentTerminal?: (ptyId: string) => ActiveAgentTerminal | null) {
    userDataDir = mkdtempSync(join(tmpdir(), 'quota-routing-'))
    writeFileSync(
      join(userDataDir, 'agent-quota-routing.json'),
      JSON.stringify({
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
      })
    )
    return new AgentQuotaRoutingService({ userDataDir, getPtyAgentTerminal })
  }

  function priorityOf(service: AgentQuotaRoutingService) {
    return service
      .recommend({ taskTier: 'standard' }, NOW)
      .then((decision) => ({
        snapshot: decision.poolSnapshots.devin_plan,
        candidate: decision.rankedCandidates.find((c) => c.candidateId === 'devin:plan-flash')
      }))
  }

  it('attributes a verified Devin PTY panel to its pool and reaches P0', async () => {
    const service = makeWindowService((ptyId) =>
      ptyId === 'pty-devin' ? devinTerminal('sess-1') : null
    )

    expect(service.ingestTerminalOutput('pty-devin', PANEL, NOW)).toBe(true)

    const { snapshot, candidate } = await priorityOf(service)
    expect(snapshot?.source).toBe('live_quota')
    expect(snapshot?.observationIsAttributed).toBe(true)
    expect(candidate?.priority?.level).toBe('P0')
    expect(candidate?.priority).toMatchObject({ windowMinutes: 10_080 })
  })

  it('keeps unattributed PTY output out of P0', async () => {
    const service = makeWindowService(() => null)

    expect(service.ingestTerminalOutput('pty-shell', PANEL, NOW)).toBe(true)

    const { snapshot, candidate } = await priorityOf(service)
    expect(snapshot?.source).toBe('live_quota')
    expect(snapshot?.observationIsAttributed).toBe(false)
    expect(candidate?.priority?.level).not.toBe('P0')
  })

  it('does not let an unattributed PTY\'s weekly complete a verified daily into P0', async () => {
    const service = makeWindowService((ptyId) =>
      ptyId === 'pty-devin' ? devinTerminal('sess-1') : null
    )

    service.ingestTerminalOutput('pty-devin', 'Daily   ■■■ 50% used · resets in 2h 10m\n', NOW)
    service.ingestTerminalOutput('pty-shell', 'Weekly  ■■■ 77% used · resets in 2h 10m\n', NOW)

    const { snapshot, candidate } = await priorityOf(service)
    expect(snapshot?.primaryWindow?.usedPercent).toBe(50)
    expect(snapshot?.secondaryWindow?.usedPercent).toBe(77)
    // One slot verified, one scraped: the pair is not a trusted dual window.
    expect(snapshot?.observationIsAttributed).toBe(false)
    expect(candidate?.priority?.level).not.toBe('P0')
  })

  it('refuses P0 when two verified PTYs each contribute one window', async () => {
    const service = makeWindowService((ptyId) =>
      ptyId === 'pty-a'
        ? devinTerminal('sess-a')
        : ptyId === 'pty-b'
          ? { ...devinTerminal('sess-b') }
          : null
    )

    service.ingestTerminalOutput('pty-a', 'Daily   ■■■ 50% used · resets in 2h 10m\n', NOW)
    service.ingestTerminalOutput('pty-b', 'Weekly  ■■■ 77% used · resets in 2h 10m\n', NOW)

    const { snapshot, candidate } = await priorityOf(service)
    expect(snapshot?.primaryWindow?.usedPercent).toBe(50)
    expect(snapshot?.secondaryWindow?.usedPercent).toBe(77)
    // Both slots carry a source, but DIFFERENT ones: not one trusted session.
    expect(snapshot?.observationIsAttributed).toBe(false)
    expect(candidate?.priority?.level).not.toBe('P0')
  })

  it('refuses P0 across a provider session switch on the same PTY', async () => {
    let sessionId = 'sess-1'
    const service = makeWindowService((ptyId) =>
      ptyId === 'pty-devin' ? devinTerminal(sessionId) : null
    )

    service.ingestTerminalOutput('pty-devin', 'Daily   ■■■ 50% used · resets in 2h 10m\n', NOW)
    sessionId = 'sess-2'
    service.ingestTerminalOutput('pty-devin', 'Weekly  ■■■ 77% used · resets in 2h 10m\n', NOW + 1_000)

    const decision = await service.recommend({ taskTier: 'standard' }, NOW + 1_000)
    const snapshot = decision.poolSnapshots.devin_plan
    expect(snapshot?.observationIsAttributed).toBe(false)
    const candidate = decision.rankedCandidates.find((c) => c.candidateId === 'devin:plan-flash')
    expect(candidate?.priority?.level).not.toBe('P0')
  })

  it('reassembles a row split before any quota hint and binds the session first', async () => {
    const service = makeWindowService((ptyId) =>
      ptyId === 'pty-devin' ? devinTerminal('sess-1') : null
    )

    // Bind the identity even when only the start of the label has arrived.
    expect(service.ingestTerminalOutput('pty-devin', 'Da', NOW)).toBe(false)
    expect(
      service.ingestTerminalOutput(
        'pty-devin',
        'ily   ■■■ 50% used · resets in 2h 10m\n',
        NOW + 1
      )
    ).toBe(true)

    const decision = await service.recommend({ taskTier: 'standard' }, NOW + 1)
    const snapshot = decision.poolSnapshots.devin_plan
    expect(snapshot?.primaryWindow).toMatchObject({ usedPercent: 50, observedAt: NOW + 1 })
    expect(snapshot?.observationIsAttributed).toBe(true)
  })

  it('does not re-stamp observedAt when an unterminated tail completes or a summary follows', async () => {
    const service = makeWindowService((ptyId) =>
      ptyId === 'pty-devin' ? devinTerminal('sess-1') : null
    )

    // No trailing newline: the weekly row parses from the pending tail.
    expect(service.ingestTerminalOutput('pty-devin', PANEL, NOW)).toBe(true)
    // The completing newline re-parses identical content: nothing re-emitted.
    expect(service.ingestTerminalOutput('pty-devin', '\n', NOW + 1_000)).toBe(false)
    // An unlabelled banner summary is lower trust and cannot displace the
    // explicit weekly nor refresh either window's timestamp.
    service.ingestTerminalOutput('pty-devin', 'Pro · 50% remaining (resets in 1d 2h)\n', NOW + 2_000)

    const decision = await service.recommend({ taskTier: 'standard' }, NOW + 2_000)
    const snapshot = decision.poolSnapshots.devin_plan
    expect(snapshot?.primaryWindow?.observedAt).toBe(NOW)
    expect(snapshot?.secondaryWindow?.observedAt).toBe(NOW)
    expect(snapshot?.secondaryWindow?.usedPercent).toBe(77)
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
