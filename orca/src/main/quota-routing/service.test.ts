import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentModelResolver } from './agent-model-resolver'
import { AUTO_CONFIG, autoLimits } from './auto-admission-fixture'
import type { ActiveAgentTerminal } from './pool-state-aggregator'
import { AgentQuotaRoutingService, RESIZE_INGEST_SUPPRESSION_MS } from './service'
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

  it('ignores unverified shell, non-Devin, and restoredUnconfirmed PTY output', async () => {
    const service = makeWindowService((ptyId) => {
      if (ptyId === 'pty-restored') {
        return { ...devinTerminal('sess-old'), restoredUnconfirmed: true }
      }
      if (ptyId === 'pty-codex') {
        return { agent: 'codex', profile: 'gpt-6.3-astra', providerSessionId: 'c-1', connectionId: null }
      }
      return null
    })

    expect(service.ingestTerminalOutput('pty-shell', PANEL, NOW)).toBe(false)
    expect(service.ingestTerminalOutput('pty-restored', PANEL, NOW)).toBe(false)
    expect(service.ingestTerminalOutput('pty-codex', PANEL, NOW)).toBe(false)

    const { snapshot, candidate } = await priorityOf(service)
    expect(snapshot?.source).not.toBe('live_quota')
    expect(snapshot?.primaryWindow).toBeNull()
    expect(snapshot?.secondaryWindow).toBeNull()
    expect(candidate?.priority?.level).not.toBe('P0')
  })

  it('captures /usage from a pre-prompt live Devin PTY as unattributed live_quota (not P0)', async () => {
    const service = makeWindowService((ptyId) =>
      ptyId === 'pty-devin-fresh'
        ? { agent: 'devin', profile: null, providerSessionId: null, connectionId: null }
        : null
    )

    expect(service.ingestTerminalOutput('pty-devin-fresh', PANEL, NOW)).toBe(true)

    const { snapshot, candidate } = await priorityOf(service)
    expect(snapshot?.source).toBe('live_quota')
    expect(snapshot?.primaryWindow?.usedPercent).toBe(50)
    expect(snapshot?.secondaryWindow?.usedPercent).toBe(77)
    expect(snapshot?.observationIsAttributed).toBe(false)
    expect(candidate?.priority?.level).not.toBe('P0')
  })

  it('keeps a verified Devin PTY whose model has no window pool out of P0', async () => {
    const service = makeWindowService((ptyId) =>
      ptyId === 'pty-devin-unmapped'
        ? { ...devinTerminal('sess-free'), profile: 'unknown-model' }
        : null
    )

    expect(service.ingestTerminalOutput('pty-devin-unmapped', PANEL, NOW)).toBe(true)

    const { snapshot, candidate } = await priorityOf(service)
    expect(snapshot?.source).toBe('live_quota')
    expect(snapshot?.observationIsAttributed).toBe(false)
    expect(candidate?.priority?.level).not.toBe('P0')
  })

  it('does not let an unmapped Devin PTY\'s weekly complete a verified daily into P0', async () => {
    const service = makeWindowService((ptyId) =>
      ptyId === 'pty-devin'
        ? devinTerminal('sess-1')
        : ptyId === 'pty-devin-unmapped'
          ? { ...devinTerminal('sess-free'), profile: 'unknown-model' }
          : null
    )

    service.ingestTerminalOutput('pty-devin', 'Daily   ■■■ 50% used · resets in 2h 10m\n', NOW)
    service.ingestTerminalOutput('pty-devin-unmapped', 'Weekly  ■■■ 77% used · resets in 2h 10m\n', NOW)

    const { snapshot, candidate } = await priorityOf(service)
    expect(snapshot?.primaryWindow?.usedPercent).toBe(50)
    expect(snapshot?.secondaryWindow?.usedPercent).toBe(77)
    // One slot verified, one unmapped: the pair is not a trusted dual window.
    expect(snapshot?.observationIsAttributed).toBe(false)
    expect(candidate?.priority?.level).not.toBe('P0')
  })

  it('suppresses resize repaint bursts and clears partial lines until the suppression window ends', async () => {
    const service = makeWindowService((ptyId) =>
      ptyId === 'pty-devin' ? devinTerminal('sess-1') : null
    )

    // Partial line before resize must be discarded on resize.
    expect(service.ingestTerminalOutput('pty-devin', 'Da', NOW)).toBe(false)
    service.noteTerminalResize('pty-devin', NOW + 10)

    // Historical /usage repainted during SIGWINCH burst is ignored.
    expect(service.ingestTerminalOutput('pty-devin', PANEL, NOW + 10 + 500)).toBe(false)
    expect((await priorityOf(service)).snapshot?.primaryWindow).toBeNull()

    // Fragment after suppression ends does not glue onto the pre-resize 'Da'.
    const afterSuppression = NOW + 10 + RESIZE_INGEST_SUPPRESSION_MS
    expect(
      service.ingestTerminalOutput(
        'pty-devin',
        'ily   ■■■ 50% used · resets in 2h 10m\n',
        afterSuppression
      )
    ).toBe(false)

    // Fresh /usage after the suppression window is accepted normally.
    expect(service.ingestTerminalOutput('pty-devin', PANEL, afterSuppression + 1)).toBe(true)
    const decision = await service.recommend({ taskTier: 'standard' }, afterSuppression + 1)
    const snapshot = decision.poolSnapshots.devin_plan
    const candidate = decision.rankedCandidates.find((c) => c.candidateId === 'devin:plan-flash')
    expect(snapshot?.primaryWindow).toMatchObject({ usedPercent: 50, observedAt: afterSuppression + 1 })
    expect(snapshot?.secondaryWindow).toMatchObject({ usedPercent: 77, observedAt: afterSuppression + 1 })
    expect(candidate?.priority?.level).toBe('P0')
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
      writeFileSync(
        join(dir, 'config.toml'),
        'model = "example-default"\nmodel_provider = "other"'
      )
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
