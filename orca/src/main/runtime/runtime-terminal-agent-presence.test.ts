import { describe, expect, it } from 'vitest'
import { RuntimeTerminalAgentPresence } from './runtime-terminal-agent-presence'
import type { RuntimePtyWorktreeRecord } from './runtime-terminal-state-records'

function presenceWithPty(overrides: Partial<RuntimePtyWorktreeRecord>) {
  const pty = {
    ptyId: 'pty-1',
    launchAgent: null,
    launchToken: null,
    launchIncarnationId: null,
    incarnationId: null,
    lastOscTitle: 'Codex working',
    lastOscTitleAt: 5,
    lastAgentStatus: 'working',
    lastAgentStatusObservedLive: false,
    title: null,
    titleUpdatedAt: null,
    managementTitle: null,
    managementTitleAt: null,
    tailBuffer: [],
    tailPartialLine: '',
    preview: '',
    ...overrides
  } as unknown as RuntimePtyWorktreeRecord
  const presence = new RuntimeTerminalAgentPresence({
    getLivePty: () => pty,
    getLiveLeaf: () => {
      throw new Error('unexpected leaf lookup')
    },
    getPrimaryLeaf: () => null,
    getTrackedPty: () => null,
    getTabTitle: () => null,
    getForegroundProcess: () => null
  })
  return presence
}

describe('RuntimeTerminalAgentPresence', () => {
  it('does not treat an inherited status or title as a running agent', async () => {
    await expect(presenceWithPty({}).isRunning('handle-1')).resolves.toBe(false)
  })

  it('keeps recognizing an observed-live agent status', async () => {
    await expect(
      presenceWithPty({ lastAgentStatusObservedLive: true }).isRunning('handle-1')
    ).resolves.toBe(true)
  })
})
