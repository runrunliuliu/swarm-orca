import { describe, expect, it } from 'vitest'
import { describeBotTabLifecycle } from './bot-tab-lifecycle'

const tab = {
  id: 'tab-1',
  title: 'BOT',
  launchAgent: 'claude' as const,
  mirroredPaneTitlesByLeafId: undefined
}

const PANE_KEY = 'tab-1:11111111-1111-4111-8111-111111111111'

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

function agentEntry(overrides: Record<string, unknown> = {}) {
  const now = Date.now()
  return {
    paneKey: PANE_KEY,
    state: 'working',
    updatedAt: now,
    stateStartedAt: now,
    stateHistory: [],
    prompt: '',
    agentType: 'claude',
    ...overrides
  }
}

function lifecycleWith(entry: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return describeBotTabLifecycle({
    tab,
    state: state({
      ptyIdsByTabId: { 'tab-1': ['pty-1'] },
      agentStatusByPaneKey: { [PANE_KEY]: entry },
      ...extra
    }),
    viewMounted: false
  })
}

describe('describeBotTabLifecycle', () => {
  it('keeps view, PTY, agent and work dimensions distinct', () => {
    expect(lifecycleWith(agentEntry())).toEqual({
      view: 'hidden',
      pty: 'alive',
      agent: 'ready',
      work: 'working',
      unread: false
    })
  })

  it('keeps an unacked completion marked unread and done, scoped to its tab', () => {
    const snapshot = state({
      unreadAgentCompletionPanes: { 'tab-1:1': 'agent-completion' }
    })
    const result = (id: string) =>
      describeBotTabLifecycle({ tab: { ...tab, id }, state: snapshot, viewMounted: false })
    expect(result('tab-1')).toMatchObject({ work: 'done', unread: true })
    expect(result('tab-10')).toMatchObject({ work: 'idle', unread: false })
  })

  it('keeps a read completion done while the fresh status row lasts', () => {
    const result = lifecycleWith(agentEntry({ state: 'done' }))
    expect(result.work).toBe('done')
    expect(result.unread).toBe(false)
  })

  it('maps failed and interrupted verdicts instead of collapsing them into done or idle', () => {
    expect(
      lifecycleWith(
        agentEntry({ state: 'done', mainAgent: { state: 'done', outcome: 'failure' } })
      ).work
    ).toBe('failed')
    expect(lifecycleWith(agentEntry({ state: 'done', interrupted: true })).work).toBe(
      'interrupted'
    )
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
      work: 'idle',
      unread: false
    })
  })

  it('reports an exited PTY and agent after process exit', () => {
    expect(describeBotTabLifecycle({ tab, state: state(), viewMounted: true })).toEqual({
      view: 'mounted',
      pty: 'exited',
      agent: 'exited',
      work: 'idle',
      unread: false
    })
  })
})
