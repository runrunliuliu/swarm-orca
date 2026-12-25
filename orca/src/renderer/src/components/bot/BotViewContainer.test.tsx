// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TerminalTab } from '../../../../shared/terminal-tab-types'
import { BOT_REQUEST_CLOSE_TAB_EVENT } from '@/lib/bot-events'

const mocks = vi.hoisted(() => ({
  closeTerminalTab: vi.fn(),
  focusTerminalTabSurface: vi.fn(),
  terminalPanePropsByTabId: new Map<
    string,
    { tabId: string; onPtyExit?: (ptyId: string, exitCode?: number) => void }
  >(),
  state: {
    activeView: 'bot',
    keybindings: {},
    settings: { terminalShortcutPolicy: 'orca-first' },
    tabsByWorktree: {} as Record<string, TerminalTab[]>,
    pendingStartupByTabId: {} as Record<string, unknown>,
    terminalLayoutsByTabId: {} as Record<string, unknown>,
    consumeSuppressedPtyExit: vi.fn(() => false),
    markUnverifiedPtyLoss: vi.fn(),
    consumeTabStartupCommand: vi.fn(),
    clearTabPtyId: vi.fn(),
    setTabLayout: vi.fn()
  },
  sessions: {
    tabs: [] as TerminalTab[],
    activeTabId: null as string | null,
    lifecycleByTabId: {},
    pendingCloseTabId: null as string | null,
    pendingRestartTabId: null,
    restartingTabId: null,
    launchUnavailable: null,
    createTab: vi.fn(),
    activateTab: vi.fn(),
    switchTab: vi.fn(),
    requestClose: vi.fn(),
    confirmClose: vi.fn(),
    cancelClose: vi.fn(),
    requestRestart: vi.fn(),
    confirmRestart: vi.fn(),
    cancelRestart: vi.fn()
  }
}))

vi.mock('@/store', () => {
  const useAppStore = Object.assign(
    (selector: (state: typeof mocks.state) => unknown) => selector(mocks.state),
    { getState: () => mocks.state }
  )
  return { useAppStore }
})
vi.mock('./use-bot-sessions', () => ({
  useBotSessions: () => mocks.sessions
}))
vi.mock('./bot-tab-actions', () => ({
  resolveBotActiveTabId: () => mocks.sessions.activeTabId
}))
vi.mock('../terminal-pane/TerminalPane', () => ({
  default: (props: {
    tabId: string
    onPtyExit?: (ptyId: string, exitCode?: number) => void
  }) => {
    mocks.terminalPanePropsByTabId.set(props.tabId, props)
    return <div data-testid="terminal-pane" data-tab={props.tabId} />
  }
}))
vi.mock('../terminal/terminal-tab-actions', () => ({
  closeTerminalTab: mocks.closeTerminalTab
}))
vi.mock('@/lib/focus-terminal-tab-surface', () => ({
  focusTerminalTabSurface: mocks.focusTerminalTabSurface
}))

import BotViewContainer from './BotViewContainer'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

let root: Root | null = null
let container: HTMLDivElement | null = null

beforeEach(() => {
  mocks.closeTerminalTab.mockClear()
  mocks.focusTerminalTabSurface.mockClear()
  mocks.terminalPanePropsByTabId.clear()
  mocks.state.consumeSuppressedPtyExit.mockClear()
  mocks.state.markUnverifiedPtyLoss.mockClear()
  mocks.state.consumeTabStartupCommand.mockClear()
  mocks.state.clearTabPtyId.mockClear()
  mocks.state.setTabLayout.mockClear()
  mocks.state.pendingStartupByTabId = {}
  mocks.state.terminalLayoutsByTabId = {
    t1: { ptyIdsByLeafId: { leaf: 'pty-1' } }
  }
  mocks.sessions.tabs = [
    { id: 't1', title: 'Claude', worktreeId: '__orca_bot__', createdAt: 1, sortOrder: 0 } as TerminalTab,
    { id: 't2', title: 'Codex', worktreeId: '__orca_bot__', createdAt: 2, sortOrder: 1 } as TerminalTab
  ]
  mocks.state.tabsByWorktree = { __orca_bot__: mocks.sessions.tabs }
  mocks.sessions.activeTabId = 't1'
  mocks.sessions.lifecycleByTabId = {}
  mocks.sessions.pendingCloseTabId = null
  mocks.sessions.requestClose.mockClear()
  if (!container) {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  }
})

afterEach(() => {
  act(() => root?.unmount())
  root = null
  container?.remove()
  container = null
})

describe('BotViewContainer keepalive', () => {
  it('hides with hidden+inert+aria-hidden without unmounting terminal panes when switching views', () => {
    act(() => {
      root!.render(<BotViewContainer isActive />)
    })
    const view = container!.querySelector<HTMLDivElement>('[data-bot-view-container]')!
    const panesBefore = Array.from(container!.querySelectorAll('[data-testid="terminal-pane"]'))
    expect(view.classList.contains('hidden')).toBe(false)
    expect(view.getAttribute('aria-hidden')).toBe('false')
    expect(panesBefore).toHaveLength(2)

    act(() => {
      root!.render(<BotViewContainer isActive={false} />)
    })
    const hiddenView = container!.querySelector<HTMLDivElement>('[data-bot-view-container]')!
    const panesHidden = Array.from(container!.querySelectorAll('[data-testid="terminal-pane"]'))
    expect(hiddenView).toBe(view)
    expect(hiddenView.classList.contains('hidden')).toBe(true)
    expect(hiddenView.getAttribute('aria-hidden')).toBe('true')
    expect(hiddenView.hasAttribute('inert')).toBe(true)
    expect(panesHidden[0]).toBe(panesBefore[0])
    expect(panesHidden[1]).toBe(panesBefore[1])

    act(() => {
      root!.render(<BotViewContainer isActive />)
    })
    expect(container!.querySelector<HTMLDivElement>('[data-bot-view-container]')).toBe(view)
    expect(view.getAttribute('aria-hidden')).toBe('false')
  })

  it('keeps the tab mounted on normal PTY exit while clearing liveness state', () => {
    act(() => {
      root!.render(<BotViewContainer isActive />)
    })
    const paneProps = mocks.terminalPanePropsByTabId.get('t1')!
    expect(paneProps.tabId).toBe('t1')

    act(() => {
      paneProps.onPtyExit?.('pty-1', 0)
    })

    expect(mocks.closeTerminalTab).not.toHaveBeenCalled()
    expect(mocks.state.clearTabPtyId).toHaveBeenCalledWith('t1', 'pty-1')
    expect(mocks.state.setTabLayout).toHaveBeenCalledWith(
      't1',
      expect.objectContaining({ ptyIdsByLeafId: undefined })
    )
    expect(mocks.sessions.tabs.map((tab) => tab.id)).toEqual(['t1', 't2'])
    expect(container!.querySelectorAll('[data-testid="terminal-pane"]')).toHaveLength(2)
  })

  it('routes IPC/native close through the view close request (confirmation path)', () => {
    act(() => {
      root!.render(<BotViewContainer isActive />)
    })
    const event = new CustomEvent(BOT_REQUEST_CLOSE_TAB_EVENT, {
      detail: { tabId: 't1' },
      cancelable: true
    })

    act(() => {
      window.dispatchEvent(event)
    })

    expect(event.defaultPrevented).toBe(true)
    expect(mocks.sessions.requestClose).toHaveBeenCalledWith('t1')
  })
})
