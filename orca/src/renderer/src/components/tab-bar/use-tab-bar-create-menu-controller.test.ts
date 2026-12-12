// @vitest-environment happy-dom

import { act, renderHook } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { useTabBarCreateMenuController } from './use-tab-bar-create-menu-controller'

function makeArgs(worktreeId: string) {
  return {
    worktreeId,
    resolvedGroupId: 'g',
    terminalOnly: false,
    mobileEmulatorEnabled: false,
    managedBrowserCreationEnabled: false,
    mobileEmulatorCreationEnabled: false,
    workspaceHasSimulatorTab: false,
    showWindowsShellMenu: false,
    projectRuntimeShellMenuMode: null,
    defaultWindowsShell: '',
    defaultWindowsPowerShellImplementation: 'auto' as const,
    windowsTerminalCapabilities: {
      wslAvailable: false,
      wslDistros: [],
      pwshAvailable: false,
      gitBashAvailable: false,
      hostPlatform: null,
      isLoading: false
    },
    agentLaunchOptions: [],
    onNewTerminalTab: vi.fn(),
    onNewBrowserTab: vi.fn()
  }
}

describe('useTabBarCreateMenuController', () => {
  it('closes the menu and clears the query when the worktree changes', () => {
    const { result, rerender } = renderHook(
      (props: { worktreeId: string }) => useTabBarCreateMenuController(makeArgs(props.worktreeId)),
      { initialProps: { worktreeId: 'wt-1' } }
    )

    act(() => {
      result.current.setNewTabMenuOpen(true)
      result.current.setCreateMenuQuery('devin')
    })
    expect(result.current.newTabMenuOpen).toBe(true)
    // A non-empty query hides the static create items.
    expect(result.current.showStaticCreateMenuItems).toBe(false)

    rerender({ worktreeId: 'wt-2' })

    expect(result.current.newTabMenuOpen).toBe(false)
    expect(result.current.showStaticCreateMenuItems).toBe(true)
  })
})
