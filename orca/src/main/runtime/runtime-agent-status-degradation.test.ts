import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AGENT_STATUS_STALE_AFTER_MS,
  type AgentStatusIpcPayload
} from '../../shared/agent-status-types'
import {
  AGENT_STATUS_HOOK_DEGRADATION_CAPABILITY,
  AGENT_STATUS_HOOK_MISSING_ERROR_CODE
} from '../../shared/runtime-types'
import { OrcaRuntimeService } from './orca-runtime'
import {
  AGENT_STATUS_HOOK_MISSING_AFTER_MS,
  collectRuntimeAgentStatusDegradations
} from './runtime-agent-status-degradation'
import type { RuntimePtyWorktreeRecord } from './runtime-terminal-state-records'

const NOW = 1_800_000_000_000
const LEAF_ID = '11111111-1111-4111-8111-111111111111'
const TAB_ID = 'tab-trae-1'
const PANE_KEY = `${TAB_ID}:${LEAF_ID}`

function makePty(overrides: Partial<RuntimePtyWorktreeRecord> = {}): RuntimePtyWorktreeRecord {
  return {
    ptyId: 'pty-1',
    incarnationId: 'inc-1',
    worktreeId: 'repo::/wt',
    connectionId: null,
    runtimeSessionOwned: true,
    isWsl: false,
    wslDistro: null,
    tabId: TAB_ID,
    paneKey: PANE_KEY,
    spawnPaneKey: PANE_KEY,
    spawnPaneKeyIncarnationId: 'inc-1',
    spawnPaneKeyAliasTarget: null,
    surfaceRecordedAtGraphSequence: 0,
    launchConfig: null,
    launchToken: 'tok-1',
    launchIncarnationId: 'inc-1',
    launchAgent: 'trae',
    launchAgentObservedAtEpochMs: NOW - AGENT_STATUS_HOOK_MISSING_AFTER_MS - 1_000,
    observedAgentCliVersion: null,
    agentSessionOwners: [],
    foregroundAgent: null,
    connected: true,
    disconnectedAt: null,
    lastExitCode: null,
    lastExitCause: null,
    lastAgentStatus: null,
    lastAgentStatusObservedLive: false,
    lastAgentStatusStartedAtEpochMs: null,
    lastAgentStatusRichInvalidatedAtEpochMs: null,
    lastOscTitle: null,
    lastOscTitleAt: null,
    lastOscTitleEpochMs: null,
    managementTitle: null,
    managementTitleAt: null,
    controllerTitle: null,
    title: 'Run worktree-delivery flow',
    titleUpdatedAt: 1,
    lastOutputAt: NOW - 5_000,
    tailBuffer: [],
    tailTranscriptBuffer: [],
    tailTranscriptChars: 0,
    tailPartialLine: '',
    tailPendingAnsi: '',
    tailRedrawCursor: null,
    tailTruncated: false,
    tailLinesTotal: 0,
    preview: '',
    waitBlockedAt: null,
    ...overrides
  }
}

function makeHookRow(overrides: Partial<AgentStatusIpcPayload> = {}): AgentStatusIpcPayload {
  return {
    paneKey: PANE_KEY,
    connectionId: null,
    state: 'working',
    prompt: 'Review',
    agentType: 'trae',
    receivedAt: NOW - 2_000,
    stateStartedAt: NOW - 2_000,
    ...overrides
  }
}

describe('collectRuntimeAgentStatusDegradations', () => {
  it('stays quiet inside the bounded observation window and degrades once exceeded', () => {
    const withinWindow = makePty({
      launchAgentObservedAtEpochMs: NOW - AGENT_STATUS_HOOK_MISSING_AFTER_MS + 1
    })
    expect(
      collectRuntimeAgentStatusDegradations({
        ptys: [withinWindow],
        statusRows: [],
        getTerminalHandlesForPtyId: () => ['term_1'],
        now: NOW
      })
    ).toEqual([])

    const pastWindow = makePty()
    expect(
      collectRuntimeAgentStatusDegradations({
        ptys: [pastWindow],
        statusRows: [],
        getTerminalHandlesForPtyId: () => ['term_1'],
        now: NOW
      })
    ).toEqual([
      expect.objectContaining({
        code: AGENT_STATUS_HOOK_MISSING_ERROR_CODE,
        capability: AGENT_STATUS_HOOK_DEGRADATION_CAPABILITY,
        reason: 'hook_missing',
        detail: 'panes=1 (trae=1); window=30s'
      })
    ])
  })

  it('ignores hydrated restoredUnconfirmed and stale rows, and clears on a live hook row', () => {
    const pty = makePty()
    const restoredRow = makeHookRow({ restoredUnconfirmed: true })
    const staleRow = makeHookRow({
      receivedAt: NOW - AGENT_STATUS_STALE_AFTER_MS - 1_000,
      evidenceObservedAt: NOW - AGENT_STATUS_STALE_AFTER_MS - 1_000
    })

    for (const statusRows of [[restoredRow], [staleRow]]) {
      expect(
        collectRuntimeAgentStatusDegradations({
          ptys: [pty],
          statusRows,
          getTerminalHandlesForPtyId: () => ['term_1'],
          now: NOW
        })
      ).toHaveLength(1)
    }

    // Live hook row matched by paneKey clears the degradation.
    expect(
      collectRuntimeAgentStatusDegradations({
        ptys: [pty],
        statusRows: [makeHookRow()],
        getTerminalHandlesForPtyId: () => ['term_1'],
        now: NOW
      })
    ).toEqual([])

    // A stale row stays live evidence while its structured host owns the provider child.
    expect(
      collectRuntimeAgentStatusDegradations({
        ptys: [pty],
        statusRows: [
          makeHookRow({
            structuredHost: 'owned',
            receivedAt: NOW - AGENT_STATUS_STALE_AFTER_MS - 1_000,
            evidenceObservedAt: NOW - AGENT_STATUS_STALE_AFTER_MS - 1_000
          })
        ],
        getTerminalHandlesForPtyId: () => ['term_1'],
        now: NOW
      })
    ).toEqual([])

    // Live hook row matched by terminalHandle also clears the degradation.
    expect(
      collectRuntimeAgentStatusDegradations({
        ptys: [pty],
        statusRows: [makeHookRow({ paneKey: 'other:pane', terminalHandle: 'term_1' })],
        getTerminalHandlesForPtyId: () => ['term_1'],
        now: NOW
      })
    ).toEqual([])

    // Disconnected PTY never triggers a degradation.
    expect(
      collectRuntimeAgentStatusDegradations({
        ptys: [makePty({ connected: false })],
        statusRows: [],
        getTerminalHandlesForPtyId: () => ['term_1'],
        now: NOW
      })
    ).toEqual([])
  })

  it('reports unsupported Trae CLI versions immediately even inside the hook window', () => {
    const pty = makePty({
      launchAgentObservedAtEpochMs: NOW - 1_000,
      observedAgentCliVersion: '0.219.0'
    })
    expect(
      collectRuntimeAgentStatusDegradations({
        ptys: [pty],
        statusRows: [],
        getTerminalHandlesForPtyId: () => ['term_1'],
        now: NOW
      })
    ).toEqual([
      expect.objectContaining({
        code: AGENT_STATUS_HOOK_MISSING_ERROR_CODE,
        capability: AGENT_STATUS_HOOK_DEGRADATION_CAPABILITY,
        reason: 'unsupported_trae_version',
        detail: expect.stringContaining('version=0.219.0')
      })
    ])
  })
})

describe('OrcaRuntimeService status degradations for hook-less Trae panes', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('warns once on an unsupported Trae banner and surfaces both version and hook-missing degradations', () => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const statusRows: AgentStatusIpcPayload[] = []
    const runtime = new OrcaRuntimeService(null, undefined, {
      getAgentStatusSnapshot: () => statusRows
    })
    const agentHookDegradations = () =>
      (runtime.getStatus().degradations ?? []).filter(
        (d) => d.code === AGENT_STATUS_HOOK_MISSING_ERROR_CODE
      )

    runtime.registerPty('pty-trae', 'repo::/wt', null, {
      tabId: TAB_ID,
      leafId: LEAF_ID,
      incarnationId: 'inc-1',
      agentLaunchAuthority: { launchToken: 'tok-trae', launchAgent: 'trae' }
    })

    // Freshly launched within window: no agent-hook degradations yet.
    expect(agentHookDegradations()).toEqual([])

    // Unsupported Trae 0.219.0 banner split across chunks warns once and surfaces immediately.
    runtime.onPtyData('pty-trae', '  TRAE CLI (v0.2', NOW + 100)
    runtime.onPtyData('pty-trae', '19.0)\r\n', NOW + 200)
    expect(warnSpy).toHaveBeenCalledTimes(1)
    expect(warnSpy.mock.calls[0]?.[0]).toContain('0.219.0')
    expect(agentHookDegradations()).toEqual([
      expect.objectContaining({
        code: AGENT_STATUS_HOOK_MISSING_ERROR_CODE,
        reason: 'unsupported_trae_version'
      })
    ])

    // Past the bounded window with no hook row: hook_missing degradation also appears.
    vi.advanceTimersByTime(AGENT_STATUS_HOOK_MISSING_AFTER_MS + 1_000)
    expect(agentHookDegradations().map((d) => d.reason)).toEqual([
      'unsupported_trae_version',
      'hook_missing'
    ])

    // Once a live hook row arrives, hook_missing clears while unsupported_trae_version stays visible.
    statusRows.push(makeHookRow({ receivedAt: Date.now(), stateStartedAt: Date.now() }))
    expect(agentHookDegradations().map((d) => d.reason)).toEqual(['unsupported_trae_version'])
  })

  it('does not warn on a supported Trae banner version', () => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const runtime = new OrcaRuntimeService(null, undefined, { getAgentStatusSnapshot: () => [] })
    const agentHookDegradations = () =>
      (runtime.getStatus().degradations ?? []).filter(
        (d) => d.code === AGENT_STATUS_HOOK_MISSING_ERROR_CODE
      )

    runtime.registerPty('pty-trae-ok', 'repo::/wt', null, {
      tabId: TAB_ID,
      leafId: LEAF_ID,
      incarnationId: 'inc-1',
      agentLaunchAuthority: { launchToken: 'tok-trae-ok', launchAgent: 'trae' }
    })
    runtime.onPtyData('pty-trae-ok', '  TRAE CLI (v0.212.1)\r\n', NOW + 100)
    expect(warnSpy).not.toHaveBeenCalled()
    expect(agentHookDegradations()).toEqual([])
  })
})
