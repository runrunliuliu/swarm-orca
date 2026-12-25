// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from 'vitest'
import { BOT_REQUEST_CLOSE_TAB_EVENT } from './bot-events'

const mocks = vi.hoisted(() => ({
  closeWorkspaceBrowserTab: vi.fn(() => ({
    closesLocally: true,
    removesVisibleTab: true,
    localCloseReason: undefined
  })),
  closeUnifiedTab: vi.fn(),
  closeBrowserTab: vi.fn()
}))

let state: Record<string, unknown> = {}

vi.mock('@/store', () => ({
  useAppStore: {
    getState: () => state
  }
}))
vi.mock('./workspace-browser-tab-close', () => ({
  closeWorkspaceBrowserTab: mocks.closeWorkspaceBrowserTab
}))

import { dispatchWorkspaceTabCommand } from './workspace-tab-commands'

afterEach(() => {
  vi.clearAllMocks()
  state = {}
})

describe('BOT workspace tab commands', () => {
  it('does not fall back to a background project browser tab when BOT has no tabs', () => {
    state = {
      activeView: 'bot',
      activeWorktreeId: 'wt-1',
      activeTabType: 'browser',
      activeBrowserTabId: 'workspace-1',
      activeTabId: null,
      activeTabIdByWorktree: { __orca_bot__: null },
      tabsByWorktree: {},
      unifiedTabsByWorktree: {},
      groupsByWorktree: {},
      activeGroupIdByWorktree: {},
      browserTabsByWorktree: { 'wt-1': [{ id: 'workspace-1' }] },
      browserPagesByWorkspace: { 'workspace-1': [{ id: 'page-1', workspaceId: 'workspace-1' }] },
      getActiveTab: () => null,
      closeUnifiedTab: mocks.closeUnifiedTab,
      closeBrowserTab: mocks.closeBrowserTab,
      closeFile: vi.fn(),
      reconcileWorktreeTabModel: () => ({ renderableTabCount: 1 }),
      requestPinnedTabCloseConfirm: vi.fn(),
      setActiveWorktree: vi.fn(),
      openFiles: []
    }

    expect(dispatchWorkspaceTabCommand({ type: 'close' })).toBe(false)
    expect(mocks.closeWorkspaceBrowserTab).not.toHaveBeenCalled()
    expect(mocks.closeBrowserTab).not.toHaveBeenCalled()
    expect(mocks.closeUnifiedTab).not.toHaveBeenCalled()
  })

  it('never silently closes a running BOT tab when no BOT view is mounted', () => {
    const unified = {
      id: 'unified-bot-1',
      entityId: 't1',
      worktreeId: '__orca_bot__',
      groupId: 'g1',
      contentType: 'terminal'
    }
    state = {
      activeView: 'bot',
      activeWorktreeId: 'wt-1',
      activeTabType: 'terminal',
      activeBrowserTabId: null,
      activeTabIdByWorktree: { __orca_bot__: 't1' },
      tabsByWorktree: { __orca_bot__: [{ id: 't1', worktreeId: '__orca_bot__' }] },
      unifiedTabsByWorktree: { __orca_bot__: [unified] },
      groupsByWorktree: { __orca_bot__: [{ id: 'g1', activeTabId: 'unified-bot-1', tabOrder: ['unified-bot-1'] }] },
      activeGroupIdByWorktree: { __orca_bot__: 'g1' },
      ptyIdsByTabId: { t1: ['pty-1'] },
      terminalLayoutsByTabId: {},
      pendingStartupByTabId: {},
      browserTabsByWorktree: {},
      browserPagesByWorkspace: {},
      getActiveTab: (worktreeId: string) =>
        worktreeId === '__orca_bot__' ? unified : null,
      closeUnifiedTab: mocks.closeUnifiedTab,
      closeBrowserTab: mocks.closeBrowserTab,
      closeFile: vi.fn(),
      reconcileWorktreeTabModel: () => ({ renderableTabCount: 1 }),
      requestPinnedTabCloseConfirm: vi.fn(),
      setActiveWorktree: vi.fn(),
      openFiles: []
    }

    expect(dispatchWorkspaceTabCommand({ type: 'close' })).toBe(false)
    expect(mocks.closeUnifiedTab).not.toHaveBeenCalled()
  })

  it('routes a native/IPC close of a BOT terminal through the view close request event', () => {
    const unified = {
      id: 'unified-bot-1',
      entityId: 't1',
      worktreeId: '__orca_bot__',
      groupId: 'g1',
      contentType: 'terminal'
    }
    state = {
      activeView: 'bot',
      activeWorktreeId: 'wt-1',
      activeTabType: 'terminal',
      activeBrowserTabId: null,
      activeTabIdByWorktree: { __orca_bot__: 't1' },
      tabsByWorktree: { __orca_bot__: [{ id: 't1', worktreeId: '__orca_bot__' }] },
      unifiedTabsByWorktree: { __orca_bot__: [unified] },
      groupsByWorktree: { __orca_bot__: [{ id: 'g1', activeTabId: 'unified-bot-1', tabOrder: ['unified-bot-1'] }] },
      activeGroupIdByWorktree: { __orca_bot__: 'g1' },
      browserTabsByWorktree: {},
      browserPagesByWorkspace: {},
      getActiveTab: (worktreeId: string) =>
        worktreeId === '__orca_bot__' ? unified : null,
      closeUnifiedTab: mocks.closeUnifiedTab,
      closeBrowserTab: mocks.closeBrowserTab,
      closeFile: vi.fn(),
      reconcileWorktreeTabModel: () => ({ renderableTabCount: 1 }),
      requestPinnedTabCloseConfirm: vi.fn(),
      setActiveWorktree: vi.fn(),
      openFiles: []
    }
    const listener = vi.fn((event: Event) => {
      expect((event as CustomEvent).detail).toEqual({ tabId: 't1' })
      event.preventDefault()
    })
    window.addEventListener(BOT_REQUEST_CLOSE_TAB_EVENT, listener)
    try {
      expect(dispatchWorkspaceTabCommand({ type: 'close' })).toBe(true)
    } finally {
      window.removeEventListener(BOT_REQUEST_CLOSE_TAB_EVENT, listener)
    }
    expect(listener).toHaveBeenCalledTimes(1)
    expect(mocks.closeUnifiedTab).not.toHaveBeenCalled()
  })
})
