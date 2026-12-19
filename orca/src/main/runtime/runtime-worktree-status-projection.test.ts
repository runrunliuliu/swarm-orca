import { describe, expect, it } from 'vitest'
import { getLeafWorktreeStatus } from './runtime-worktree-status-projection'

function leafWith(status: 'working' | 'permission' | 'idle', observedLive: boolean) {
  return {
    ptyId: 'pty-1',
    paneTitle: null,
    paneTitleUpdatedAt: null,
    lastOscTitle: null,
    lastOscTitleAt: null,
    lastAgentStatus: status,
    lastAgentStatusObservedLive: observedLive
  }
}

describe('getLeafWorktreeStatus', () => {
  it('reports working only for a live-observed status', () => {
    expect(getLeafWorktreeStatus(leafWith('working', true), null)).toBe('working')
    expect(getLeafWorktreeStatus(leafWith('working', false), null)).toBe('active')
    expect(getLeafWorktreeStatus(leafWith('permission', false), null)).toBe('active')
  })

  it('ignores an inherited OSC title when the status was not observed live', () => {
    const leaf = {
      ...leafWith('idle', false),
      lastOscTitle: 'Codex working',
      lastOscTitleAt: 5
    }
    expect(getLeafWorktreeStatus(leaf, null)).toBe('active')
  })

  it('keeps the status fallback for callers that predate the observed-live field', () => {
    const leaf = leafWith('working', true)
    delete (leaf as { lastAgentStatusObservedLive?: boolean }).lastAgentStatusObservedLive
    expect(getLeafWorktreeStatus(leaf, null)).toBe('working')
  })
})
