import { describe, expect, it } from 'vitest'
import { createUIStore } from './ui-slice-test-harness'

describe('BOT page navigation', () => {
  it('opens the BOT view without changing activeWorktreeId', () => {
    const store = createUIStore()
    store.setState({ activeView: 'terminal', activeWorktreeId: 'repo::/worktree-a' })

    store.getState().openBotPage()

    expect(store.getState().activeView).toBe('bot')
    expect(store.getState().activeWorktreeId).toBe('repo::/worktree-a')
    expect(store.getState().previousViewBeforeBot).toBe('terminal')
    expect(store.getState().worktreeNavHistory.at(-1)).toBe('bot')
  })

  it('returns to the previous view on close and keeps the project selection', () => {
    const store = createUIStore()
    store.setState({
      activeView: 'activity',
      previousViewBeforeActivity: 'terminal',
      activeWorktreeId: 'repo::/worktree-a'
    })

    store.getState().openBotPage()
    expect(store.getState().previousViewBeforeBot).toBe('activity')
    store.getState().closeBotPage()

    expect(store.getState().activeView).toBe('activity')
    expect(store.getState().activeWorktreeId).toBe('repo::/worktree-a')
  })

  it('keeps the original return target when reopened while already active', () => {
    const store = createUIStore()
    store.setState({ activeView: 'tasks', activeWorktreeId: 'repo::/worktree-a' })

    store.getState().openBotPage()
    store.getState().openBotPage()

    expect(store.getState().previousViewBeforeBot).toBe('tasks')
    store.getState().closeBotPage()
    expect(store.getState().activeView).toBe('tasks')
  })
})
