import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { findAgentStatusRowForHandle } from './auto-evolve-launches'
import type { AgentStatusIpcPayload } from '../../shared/agent-status-ipc-payload'
import { AUTO_CONFIG, autoLimits } from './auto-admission-fixture'
import { AgentHookServer } from '../agent-hooks/server'
import { TerminalRunFactsRegister } from '../runtime/terminal-run-facts'
import { makePaneKey } from '../../shared/stable-pane-id'
import { createHostQuotaRoutingService } from './host-quota-routing'
import { MANUAL_INPUT_PENDING_MS } from './pool-admission'

it('rebinds hydrated done rows to the surviving PTY by paneKey after restart', async () => {
  const NOW = Date.now()
  const userDataDir = mkdtempSync(join(tmpdir(), 'quota-routing-'))
  writeFileSync(join(userDataDir, 'agent-quota-routing.json'), JSON.stringify(AUTO_CONFIG))
  const paneKey = makePaneKey('tab', '11111111-1111-4111-8111-111111111111')
  // Exercise disk restore without binding a listener or starting provider scanners.
  class HistoryServer extends AgentHookServer {
    constructor(dir: string) {
      super()
      this.configureEndpointPaths(dir)
      this.hydrateLastStatusFromDisk()
    }
  }
  let server = new HistoryServer(userDataDir)
  // The daemon-kept PTY the GUI took back over: live by paneKey, with real run
  // facts — the hydrated row's stripped terminalHandle is never consulted.
  let livePtyId: string | null | undefined = null
  let lastOutputAt: number | null = null
  const runFacts = new TerminalRunFactsRegister()
  const runtime = {
    getLivePtyIdForPaneKey: () => livePtyId,
    getLastOutputAt: () => lastOutputAt,
    terminalRunFacts: runFacts
  }
  const service = createHostQuotaRoutingService({
    userDataDir,
    getRateLimitState: () => autoLimits(NOW),
    readDefaultLaunchIdentity: () => ({ profile: 'default', modelId: 'gpt-5.2-codex' }),
    hooks: {
      getStatusSnapshot: () => server.getStatusSnapshot()
    },
    getRuntime: () => runtime,
    // Keep routing reads hermetic: the host default would spawn a real `devin` PTY.
    probeDevinQuotaWindows: async () => null
  })
  const recommend = (now = NOW) => service.recommend({ mode: 'auto' }, now)
  const unverified = { status: 'held', reason: 'activity_unverified' }
  try {
    server.ingestTerminalStatus({
      paneKey,
      terminalHandle: 'term',
      connectionId: null,
      payload: { state: 'done', agentType: 'codex', prompt: '' }
    })
    // No live PTY on the pane: the done row is history and cannot hold the pool.
    expect((await recommend()).selectedCandidateId).toBe('codex:default')
    // Restart: the row hydrates without its terminalHandle.
    server.stop()
    server = new HistoryServer(userDataDir)
    expect(server.getStatusSnapshot()).toMatchObject([{ paneKey, state: 'done' }])
    expect(server.getStatusSnapshot()[0].terminalHandle).toBeUndefined()
    livePtyId = 'pty-survivor'
    // A live PTY whose run facts were never planted reads as unobservable.
    expect((await recommend()).poolSnapshots.codex_pool.admission).toMatchObject(unverified)
    // Inventory adoption plants the record; observable and quiet → admitted.
    runFacts.ensureRunFacts('pty-survivor', 'inc-1')
    expect((await recommend()).selectedCandidateId).toBe('codex:default')
    // Live output after input keeps the pool active beyond the startup grace period.
    runFacts.recordInput('pty-survivor', 'driving', 'ls\r', NOW)
    lastOutputAt = NOW + MANUAL_INPUT_PENDING_MS
    expect((await recommend(lastOutputAt)).poolSnapshots.codex_pool.admission).toMatchObject({
      status: 'held',
      reason: 'manual_activity'
    })
    // Cold start before the first local inventory: the registry cannot answer,
    // so the pool stays conservatively held.
    livePtyId = undefined
    expect((await recommend()).poolSnapshots.codex_pool.admission).toMatchObject(unverified)
  } finally {
    server.stop()
    rmSync(userDataDir, { recursive: true, force: true })
  }
})

it('uses the same local Pi session evidence for pending launch and idle pool attribution', async () => {
  const modelId = 'provider/flash'
  const candidate = { ...AUTO_CONFIG.candidates[0], agent: 'pi', modelId, profile: modelId }
  const userDataDir = mkdtempSync(join(tmpdir(), 'quota-pi-'))
  const NOW = Date.now()
  const rows: AgentStatusIpcPayload[] = []
  const config = {
    ...AUTO_CONFIG,
    pools: [...AUTO_CONFIG.pools, { ...AUTO_CONFIG.pools[0], poolId: 'other' }],
    candidates: [
      candidate,
      {
        ...candidate,
        candidateId: 'pi:other',
        poolId: 'other',
        profile: 'other/flash',
        modelId: 'other/flash'
      }
    ]
  }
  writeFileSync(join(userDataDir, 'agent-quota-routing.json'), JSON.stringify(config))
  const service = createHostQuotaRoutingService({
    userDataDir,
    hooks: { getStatusSnapshot: () => rows },
    getRateLimitState: () => autoLimits(NOW),
    probeDevinQuotaWindows: async () => null,
    getRuntime: () => ({
      getLivePtyIdForPaneKey: () => 'pty',
      getLastOutputAt: () => null,
      terminalRunFacts: { readLastDrivingInputAt: () => null }
    }),
    findAgentStatusRow: (handle) => findAgentStatusRowForHandle(rows, handle, 'pane')
  })
  const sessions = join(userDataDir, 'sessions')
  mkdirSync(sessions)
  const transcriptPath = join(sessions, 'pi.jsonl')
  const terminalHandle = 'term-pi'
  rows.push({
    agentType: 'pi',
    terminalHandle,
    paneKey: 'pane',
    connectionId: null,
    worktreeId: `repo::${userDataDir}`,
    providerSession: { key: 'session_id', id: 'session', transcriptPath },
    state: 'done',
    receivedAt: NOW,
    stateStartedAt: NOW,
    prompt: ''
  })
  service.autoEvolve.noteAutoEvolveLaunch({ ...candidate, terminalHandle })
  const outcome = async () => {
    await service.prepareAutoEvolveLaunchOutcome(terminalHandle)
    return service.autoEvolve.recordLaunchOutcome({ terminalHandle })
  }
  const report = (id: string, models: string[]) =>
    writeFileSync(
      transcriptPath,
      [
        { type: 'session', id, cwd: userDataDir },
        ...models.map((model) => ({
          type: 'message',
          message: { role: 'assistant', provider: 'provider', model }
        }))
      ]
        .map((row) => JSON.stringify(row))
        .concat('')
        .join('\n')
    )
  vi.stubEnv('ORCA_PI_SOURCE_AGENT_DIR', userDataDir)
  try {
    report('wrong', ['flash'])
    expect(await outcome()).toEqual({ status: 'pending' })
    report('session', ['other', 'flash'])
    expect(await outcome()).toEqual({ status: 'pending' })
    expect(
      (await service.recommend({ mode: 'auto' }, NOW)).poolSnapshots[candidate.poolId]?.admission
    ).toMatchObject({ status: 'held', reason: 'activity_unverified' })
    report('session', ['flash'])
    expect(await outcome()).toEqual({ status: 'verified', poolId: candidate.poolId })
    const decision = await service.recommend({ mode: 'auto' }, NOW)
    expect(decision.poolSnapshots[candidate.poolId]?.admission?.status).toBe('admitted')
  } finally {
    vi.unstubAllEnvs()
    service.stopDevinQuotaProbing()
    rmSync(userDataDir, { recursive: true, force: true })
  }
})

it('resolves missing HTTP-hook terminalHandle from paneKey for same-pool auto-evolve concurrency (issue #795)', async () => {
  const NOW = Date.now()
  const userDataDir = mkdtempSync(join(tmpdir(), 'quota-host-795-'))
  writeFileSync(join(userDataDir, 'agent-quota-routing.json'), JSON.stringify(AUTO_CONFIG))
  const paneKey = makePaneKey('tab', '22222222-2222-4222-8222-222222222222')
  const first = { clientMutationId: 'mut-1', terminalHandle: 'term-auto-1' }
  const rows: AgentStatusIpcPayload[] = []
  let resolvedHandle: string | undefined = first.terminalHandle
  let livePtyId: string | null | undefined = 'pty-1'
  const service = createHostQuotaRoutingService({
    userDataDir,
    hooks: { getStatusSnapshot: () => rows },
    getRateLimitState: () => {
      const limits = autoLimits(NOW)
      limits.codex!.session!.usedPercent = 20
      limits.codex!.weekly!.usedPercent = 20
      return limits
    },
    readDefaultLaunchIdentity: () => ({ profile: 'default', modelId: 'gpt-5.2-codex' }),
    findAgentStatusRow: (handle) =>
      findAgentStatusRowForHandle(rows, handle, handle === first.terminalHandle ? paneKey : null),
    probeDevinQuotaWindows: async () => null,
    getRuntime: () => ({
      getLivePtyIdForPaneKey: (key) => (key === paneKey ? livePtyId : null),
      getAgentStatusTerminalHandleForPaneKey: (key) =>
        key === paneKey ? resolvedHandle : undefined,
      getLastOutputAt: () => null,
      terminalRunFacts: { readLastDrivingInputAt: () => null }
    })
  })
  try {
    await service.recommend({ mode: 'auto', clientMutationId: first.clientMutationId }, NOW)
    const bound = await service.takeAutoEvolveRecommendation(first.clientMutationId, NOW)
    if (!bound) {
      throw new Error('Expected the first launch to be admitted')
    }
    // Real HTTP hook shape: carries paneKey, omits terminalHandle.
    rows.push({
      paneKey,
      connectionId: null,
      agentType: 'codex',
      model: 'gpt-5.2-codex',
      state: 'working',
      prompt: '',
      receivedAt: NOW,
      stateStartedAt: NOW
    })
    service.autoEvolve.noteAutoEvolveLaunch({ ...bound, terminalHandle: first.terminalHandle })
    expect(service.autoEvolve.recordLaunchOutcome(first)).toEqual({
      status: 'verified',
      poolId: 'codex_pool'
    })

    const constrained = {
      mode: 'auto' as const,
      autoEvolvePoolConstraint: { poolId: 'codex_pool', launches: [first] }
    }
    const admitted = await service.recommend(constrained, NOW)
    expect(admitted.selectedCandidateId).toBe('codex:default')
    expect(admitted.poolSnapshots.codex_pool).toMatchObject({
      activeInFlight: 1,
      autoEvolveInFlight: [first],
      admission: { status: 'admitted' }
    })

    // Unresolvable terminalHandle stays fail-closed and flags non-auto activity.
    resolvedHandle = undefined
    const unverified = await service.recommend(constrained, NOW)
    expect(unverified.selectedCandidateId).toBeNull()
    expect(unverified.poolSnapshots.codex_pool?.autoEvolveInFlight).toBeUndefined()
    expect(unverified.poolSnapshots.codex_pool?.autoEvolveInFlightFailure).toMatchObject({
      reason: 'evidence_unavailable'
    })
    const gated = unverified.rankedCandidates.find((c) => c.candidateId === 'codex:default')
    expect(gated?.skipReasons).toContain('auto_evolve_in_flight_unverified')
    expect(gated?.summary).toContain('evidence_unavailable')

    // Dead pane also stays fail-closed without resolving a handle.
    resolvedHandle = first.terminalHandle
    livePtyId = null
    expect((await service.recommend(constrained, NOW)).selectedCandidateId).toBeNull()
  } finally {
    service.stopDevinQuotaProbing()
    rmSync(userDataDir, { recursive: true, force: true })
  }
})
