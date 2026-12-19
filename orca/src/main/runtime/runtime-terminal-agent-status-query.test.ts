import { describe, expect, it } from 'vitest'
import { RuntimeTerminalAgentStatusQuery } from './runtime-terminal-agent-status-query'
import type { RuntimePtyWorktreeRecord } from './runtime-terminal-state-records'

function queryWithPty(overrides: Partial<RuntimePtyWorktreeRecord>) {
  const pty = {
    ptyId: 'pty-1',
    connected: true,
    lastOscTitle: 'Codex working',
    lastOscTitleAt: 5,
    lastAgentStatus: 'working',
    lastAgentStatusObservedLive: false,
    title: null,
    titleUpdatedAt: null,
    tailBuffer: [],
    tailPartialLine: '',
    preview: '',
    waitBlockedAt: null,
    ...overrides
  } as unknown as RuntimePtyWorktreeRecord
  const query = new RuntimeTerminalAgentStatusQuery({
    getController: () => null,
    getLivePty: () => ({ pty }),
    getLiveLeaf: () => {
      throw new Error('unexpected leaf lookup')
    },
    getPrimaryLeaf: () => null,
    getTabTitle: () => null,
    getExplicitStatus: () => null,
    getLifecycleStatus: () => null,
    isRunning: async () => false
  })
  return { query, pty }
}

describe('RuntimeTerminalAgentStatusQuery', () => {
  it('does not report inherited title or status facts as live evidence', async () => {
    const { query } = queryWithPty({})
    const snapshot = query.getSnapshot('handle-1', 'pty-1')

    expect(snapshot.title).toBeNull()
    expect(snapshot.titleStatus).toBeNull()
    await expect(query.getStatus('handle-1')).resolves.toEqual({
      handle: 'handle-1',
      isRunningAgent: false,
      status: null
    })
  })

  it('keeps reporting an observed-live status', async () => {
    const { query } = queryWithPty({ lastAgentStatusObservedLive: true })
    const snapshot = query.getSnapshot('handle-1', 'pty-1')

    expect(snapshot.title).toBe('Codex working')
    expect(snapshot.titleStatus).toBe('working')
    await expect(query.getStatus('handle-1')).resolves.toEqual({
      handle: 'handle-1',
      isRunningAgent: true,
      status: 'working'
    })
  })
})
