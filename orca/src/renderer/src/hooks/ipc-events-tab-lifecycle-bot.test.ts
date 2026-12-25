// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  createBotTab: vi.fn(async () => null),
  createFloatingWorkspaceTerminalTab: vi.fn(),
  floatingFocused: vi.fn(() => false),
  createTab: vi.fn(() => ({ id: 'project-tab' })),
  state: {
    activeView: 'bot',
    activeWorktreeId: 'wt-1',
    createTab: vi.fn(() => ({ id: 'project-tab' }))
  }
}))

vi.mock('@/store', () => ({
  useAppStore: { getState: () => mocks.state }
}))
vi.mock('@/components/bot/bot-tab-actions', () => ({
  createBotTab: mocks.createBotTab
}))
vi.mock('@/lib/floating-workspace-terminal-actions', () => ({
  createFloatingWorkspaceTerminalTab: mocks.createFloatingWorkspaceTerminalTab,
  isFloatingWorkspacePanelFocused: mocks.floatingFocused,
  resolveFloatingWorkspaceBrowserWorkspaceId: () => null
}))
vi.mock('@/lib/floating-workspace-guest-bridge', () => ({
  dispatchFloatingWorkspaceGuestClose: vi.fn(),
  dispatchFloatingWorkspaceGuestSelectIndex: vi.fn()
}))
vi.mock('@/lib/workspace-tab-commands', () => ({
  dispatchWorkspaceTabCommand: vi.fn()
}))
vi.mock('@/lib/focus-terminal-tab-surface', () => ({ focusTerminalTabSurface: vi.fn() }))
vi.mock('@/lib/worktree-runtime-owner', () => ({ getRuntimeEnvironmentIdForWorktree: () => null }))
vi.mock('@/runtime/web-runtime-session', () => ({
  createWebRuntimeSessionTerminal: vi.fn(),
  isWebRuntimeSessionActive: () => false
}))

import { registerTabLifecycleIpcBridge } from './ipc-events/tab-lifecycle-ipc-bridge'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

describe('tab lifecycle IPC bridge BOT routing', () => {
  it('routes menu/IPC new terminal to BOT instead of the background project worktree', () => {
    let newTerminalTabListener: (() => void) | null = null
    const noopUnsubscribe = () => () => {}
    vi.stubGlobal('window', {
      api: {
        ui: {
          onNewTerminalTab: (listener: () => void) => {
            newTerminalTabListener = listener
            return () => {}
          },
          onCloseActiveTab: noopUnsubscribe,
          onCloseFloatingItem: noopUnsubscribe,
          onSelectFloatingIndex: noopUnsubscribe,
          onSwitchTab: noopUnsubscribe,
          onSwitchTabAcrossAllTypes: noopUnsubscribe,
          onSwitchRecentTab: noopUnsubscribe,
          onSwitchTerminalTab: noopUnsubscribe
        }
      }
    })
    const unsubs: (() => void)[] = []
    registerTabLifecycleIpcBridge(unsubs)
    expect(newTerminalTabListener).toBeTypeOf('function')

    mocks.state = { activeView: 'bot', activeWorktreeId: 'wt-1', createTab: mocks.createTab }
    mocks.floatingFocused.mockReturnValue(false)
    newTerminalTabListener!()

    expect(mocks.createBotTab).toHaveBeenCalledTimes(1)
    expect(mocks.createTab).not.toHaveBeenCalled()
  })
})
