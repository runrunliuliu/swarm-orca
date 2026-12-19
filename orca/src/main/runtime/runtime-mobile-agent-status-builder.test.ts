import { describe, expect, it } from 'vitest'
import type { RuntimeMobileSessionTerminalTab } from '../../shared/runtime-types'
import type { RuntimeAgentRowSnapshot } from './runtime-hook-agent-row-selection'
import type { RuntimePtyWorktreeRecord } from './runtime-terminal-state-records'
import { buildRuntimeMobileAgentStatus } from './runtime-mobile-agent-status-builder'

const PROVIDER_SESSION = { key: 'session_id' as const, id: 'session-1' }
const TAB: RuntimeMobileSessionTerminalTab = {
  type: 'terminal',
  id: 'tab::leaf',
  parentTabId: 'tab',
  leafId: 'leaf',
  title: 'Terminal',
  isActive: true
}

describe('mobile agent status builder', () => {
  it('keeps provider-session identity from a terminal-handle row rejoin', () => {
    const retained: RuntimeAgentRowSnapshot = {
      paneKey: 'old-tab:old-leaf',
      connectionId: null,
      payload: { state: 'working', prompt: 'ship it', agentType: 'codex' },
      stateStartedAt: 10,
      updatedAt: 10,
      providerSession: PROVIDER_SESSION
    }

    const result = buildRuntimeMobileAgentStatus(null, TAB, 'term-1', retained, () => [], {
      getPaneKey: () => 'new-tab:new-leaf',
      getLeaf: () => null,
      getTrackedTitle: () => null
    })

    expect(result).toEqual(
      expect.objectContaining({
        agentStatus: expect.objectContaining({ providerSession: PROVIDER_SESSION })
      })
    )
  })

  it.each([
    { lastAgentStatus: 'working', observedLive: true, expected: 'working' },
    { lastAgentStatus: 'working', observedLive: false, expected: 'done' },
    { lastAgentStatus: 'permission', observedLive: true, expected: 'blocked' },
    { lastAgentStatus: 'permission', observedLive: false, expected: 'done' }
  ] as const)(
    'projects $expected for $lastAgentStatus with observedLive=$observedLive',
    ({ lastAgentStatus, observedLive, expected }) => {
      // A status kept across a same-id respawn or app restart is not evidence
      // the agent is still mid-turn; only live-observed frames may assert it (#167).
      const pty = {
        lastAgentStatus,
        lastAgentStatusObservedLive: observedLive,
        lastAgentStatusStartedAtEpochMs: null,
        lastOscTitle: null,
        lastOscTitleAt: null,
        lastOscTitleEpochMs: null,
        title: null,
        titleUpdatedAt: null,
        worktreeId: 'repo-1::/tmp/wt'
      } as unknown as RuntimePtyWorktreeRecord

      const result = buildRuntimeMobileAgentStatus(pty, TAB, 'term-1', null, () => [], {
        getPaneKey: () => 'tab:leaf',
        getLeaf: () => null,
        getTrackedTitle: () => null
      })

      expect(result.agentStatus?.state).toBe(expected)
    }
  )
})
