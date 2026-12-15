import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { AUTO_CONFIG, autoLimits } from './auto-admission-fixture'
import { AgentHookServer } from '../agent-hooks/server'
import { buildPaneLivenessProbe } from '../agent-hooks/pane-liveness-probe-install'
import { makePaneKey } from '../../shared/stable-pane-id'
import { createHostQuotaRoutingService } from './host-quota-routing'

it('rechecks pane and handle ownership across teardown and hook history restore', async () => {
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
  let paneLive = false
  let bound = true
  const runtime = {
    getPtyLiveAgent: () => null,
    getLivePaneAgentIdentity: () => (paneLive ? {} : null),
    findPtyIdForTerminalHandle: () => (bound ? 'pty' : null),
    hasTerminalHandleBinding: () => bound,
    terminalRunFacts: { readLastDrivingInputAt: () => undefined }
  }
  const service = createHostQuotaRoutingService({
    userDataDir,
    getRateLimitState: () => autoLimits(NOW),
    readDefaultLaunchIdentity: () => ({ profile: 'default', modelId: 'gpt-5.2-codex' }),
    hooks: {
      getStatusSnapshot: () => server.getStatusSnapshot(),
      getStatusSnapshotForPane: (key) => server.getStatusSnapshotForPane(key)
    },
    getRuntime: () => runtime,
    getPaneLiveness: buildPaneLivenessProbe({
      getRuntime: () => runtime,
      getStore: () => ({ getWorktreeIdForTab: () => undefined })
    })
  })
  const recommend = () => service.recommend({ mode: 'auto' }, NOW)
  const unverified = { status: 'held', reason: 'activity_unverified' }
  try {
    server.ingestTerminalStatus({
      paneKey,
      terminalHandle: 'term',
      connectionId: null,
      payload: { state: 'done', agentType: 'codex', prompt: '' }
    })
    expect((await recommend()).poolSnapshots.codex_pool.admission).toMatchObject(unverified)
    bound = false
    expect((await recommend()).selectedCandidateId).toBe('codex:default')
    server.stop()
    server = new HistoryServer(userDataDir)
    expect(server.getStatusSnapshot()).toMatchObject([{ paneKey, state: 'done' }])
    expect(server.getStatusSnapshot()[0].terminalHandle).toBeUndefined()
    expect((await recommend()).selectedCandidateId).toBe('codex:default')
    paneLive = true
    expect((await recommend()).poolSnapshots.codex_pool.admission).toMatchObject(unverified)
  } finally {
    server.stop()
    rmSync(userDataDir, { recursive: true, force: true })
  }
})
