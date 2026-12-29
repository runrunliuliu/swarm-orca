import { describe, expect, it } from 'vitest'
import { describeBotTabLifecycle } from './bot-tab-lifecycle'

const tab = {
  id: 'tab-1',
  title: 'BOT',
  launchAgent: 'claude' as const,
  mirroredPaneTitlesByLeafId: undefined
}

function state(overrides: Record<string, unknown> = {}) {
  return {
    ptyIdsByTabId: {},
    terminalLayoutsByTabId: {},
    pendingStartupByTabId: {},
    agentStatusByPaneKey: {},
    agentStatusEpoch: 0,
    runtimePaneTitlesByTabId: {},
    ...overrides
  } as never
}

describe('describeBotTabLifecycle', () => {
  it('keeps view, PTY, agent and work dimensions distinct', () => {
    const now = Date.now()
    expect(
      describeBotTabLifecycle({
        tab,
        state: state({
          ptyIdsByTabId: { 'tab-1': ['pty-1'] },
          agentStatusByPaneKey: {
            'tab-1:11111111-1111-4111-8111-111111111111': {
              paneKey: 'tab-1:11111111-1111-4111-8111-111111111111',
              state: 'working',
              prompt: '',
              updatedAt: now,
              stateStartedAt: now,
              stateHistory: [],
              agentType: 'claude'
            }
          }
        }),
        viewMounted: false
      })
    ).toEqual({
      view: 'hidden',
      pty: 'alive',
      agent: 'ready',
      work: 'working'
    })
  })

  it('keeps an unread completion after the live status disappears, scoped to its tab', () => {
    const snapshot = state({
      unreadAgentCompletionPanes: { 'tab-1:1': 'agent-completion' }
    })
    const work = (id: string) =>
      describeBotTabLifecycle({ tab: { ...tab, id }, state: snapshot, viewMounted: false }).work
    expect(work('tab-1')).toBe('done')
    expect(work('tab-10')).toBe('idle')
  })

  it('reports spawning while a queued launch has no live PTY yet', () => {
    expect(
      describeBotTabLifecycle({
        tab,
        state: state({ pendingStartupByTabId: { 'tab-1': { command: 'claude' } } }),
        viewMounted: true
      })
    ).toEqual({
      view: 'mounted',
      pty: 'spawning',
      agent: 'starting',
      work: 'idle'
    })
  })

  it('reports an exited PTY and agent after process exit', () => {
    expect(
      describeBotTabLifecycle({ tab, state: state(), viewMounted: true })
    ).toEqual({
      view: 'mounted',
      pty: 'exited',
      agent: 'exited',
      work: 'idle'
    })
  })
})
