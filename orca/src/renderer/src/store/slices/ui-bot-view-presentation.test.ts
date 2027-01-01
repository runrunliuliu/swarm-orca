import { describe, expect, it } from 'vitest'
import { BOT_DRAWER_DEFAULT_WIDTH, BOT_DRAWER_MAX_WIDTH, BOT_DRAWER_MIN_WIDTH } from '../../../../shared/constants'
import { createUIStore } from './ui-slice-test-harness'

describe('BOT companion drawer presentation', () => {
  it('toggleBotView opens fullscreen BOT and returns to the exact previous view', () => {
    const store = createUIStore()
    store.setState({ activeView: 'terminal', activeWorktreeId: 'repo::/worktree-a' })

    store.getState().toggleBotView()
    expect(store.getState().activeView).toBe('bot')
    expect(store.getState().previousViewBeforeBot).toBe('terminal')
    expect(store.getState().activeWorktreeId).toBe('repo::/worktree-a')
    expect(store.getState().botViewMode).toBe('fullscreen')
    expect(store.getState().botDrawerOpen).toBe(false)

    store.getState().toggleBotView()
    expect(store.getState().activeView).toBe('terminal')
    expect(store.getState().activeWorktreeId).toBe('repo::/worktree-a')
  })

  it('toggleBotView docks beside the project view when the drawer mode is preferred', () => {
    const store = createUIStore()
    store.setState({
      activeView: 'terminal',
      activeWorktreeId: 'repo::/worktree-a',
      botViewMode: 'drawer'
    })

    store.getState().toggleBotView()
    expect(store.getState().activeView).toBe('terminal')
    expect(store.getState().botDrawerOpen).toBe(true)
    expect(store.getState().botViewMode).toBe('drawer')

    store.getState().toggleBotView()
    expect(store.getState().botDrawerOpen).toBe(false)
    expect(store.getState().activeView).toBe('terminal')
    expect(store.getState().activeWorktreeId).toBe('repo::/worktree-a')
  })

  it('setBotViewPresentation docks an active fullscreen BOT without losing the return view', () => {
    const store = createUIStore()
    store.setState({ activeView: 'tasks', activeWorktreeId: 'repo::/worktree-a' })
    store.getState().openBotPage()

    store.getState().setBotViewPresentation('drawer')
    const state = store.getState()
    expect(state.activeView).toBe('tasks')
    expect(state.botViewMode).toBe('drawer')
    expect(state.botDrawerOpen).toBe(true)
    expect(state.activeWorktreeId).toBe('repo::/worktree-a')

    store.getState().setBotViewPresentation('fullscreen')
    expect(store.getState().activeView).toBe('bot')
    expect(store.getState().botDrawerOpen).toBe(false)
    expect(store.getState().botViewMode).toBe('fullscreen')
    expect(store.getState().previousViewBeforeBot).toBe('tasks')
  })

  it('setBotViewPresentation(hidden) closes whichever surface is showing', () => {
    const store = createUIStore()
    store.setState({ activeView: 'terminal', activeWorktreeId: 'repo::/worktree-a' })
    store.getState().setBotViewPresentation('drawer')
    store.getState().setBotViewPresentation('hidden')
    expect(store.getState().botDrawerOpen).toBe(false)
    expect(store.getState().activeView).toBe('terminal')

    store.getState().setBotViewPresentation('fullscreen')
    store.getState().setBotViewPresentation('hidden')
    expect(store.getState().activeView).toBe('terminal')
    expect(store.getState().botDrawerOpen).toBe(false)
  })

  it('setBotDrawerWidth clamps to the drawer bounds', () => {
    const store = createUIStore()
    const { setBotDrawerWidth } = store.getState()
    setBotDrawerWidth(10)
    expect(store.getState().botDrawerWidth).toBe(BOT_DRAWER_MIN_WIDTH)
    setBotDrawerWidth(99999)
    expect(store.getState().botDrawerWidth).toBe(BOT_DRAWER_MAX_WIDTH)
    setBotDrawerWidth(BOT_DRAWER_DEFAULT_WIDTH + 40)
    expect(store.getState().botDrawerWidth).toBe(BOT_DRAWER_DEFAULT_WIDTH + 40)
  })
})
