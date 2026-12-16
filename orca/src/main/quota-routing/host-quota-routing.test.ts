import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { AUTO_CONFIG, autoLimits } from './auto-admission-fixture'
import { AgentHookServer } from '../agent-hooks/server'
import { TerminalRunFactsRegister } from '../runtime/terminal-run-facts'
import { makePaneKey } from '../../shared/stable-pane-id'
import { createHostQuotaRoutingService } from './host-quota-routing'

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
  const runFacts = new TerminalRunFactsRegister()
  const runtime = {
    getPtyLiveAgent: () => null,
    getLivePtyIdForPaneKey: () => livePtyId,
    terminalRunFacts: runFacts
  }
  const service = createHostQuotaRoutingService({
    userDataDir,
    getRateLimitState: () => autoLimits(NOW),
    readDefaultLaunchIdentity: () => ({ profile: 'default', modelId: 'gpt-5.2-codex' }),
    hooks: {
      getStatusSnapshot: () => server.getStatusSnapshot(),
      getStatusSnapshotForPane: (key) => server.getStatusSnapshotForPane(key)
    },
    getRuntime: () => runtime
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
    // Observable manual input → manual-activity hold, not activity_unverified.
    runFacts.recordInput('pty-survivor', 'driving', 'ls\r', NOW - 60_000)
    expect((await recommend()).poolSnapshots.codex_pool.admission).toMatchObject({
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
