// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TerminalTab } from '../../../../shared/terminal-tab-types'

const mocks = vi.hoisted(() => ({
  closeTerminalTab: vi.fn(),
  focusTerminalTabSurface: vi.fn(),
  state: {
    activeView: 'bot',
    keybindings: {},
    settings: { terminalShortcutPolicy: 'orca-first' },
    consumeSuppressedPtyExit: vi.fn(() => false),
    markUnverifiedPtyLoss: vi.fn()
  },
  sessions: {
    tabs: [] as TerminalTab[],
    activeTabId: null as string | null,
    lifecycleByTabId: {},
    pendingCloseTabId: null as string | null,
    createTab: vi.fn(),
    activateTab: vi.fn(),
    switchTab: vi.fn(),
    requestClose: vi.fn(),
    confirmClose: vi.fn(),
    cancelClose: vi.fn()
  }
}))

vi.mock('@/store', () => ({
  useAppStore: { getState: () => mocks.state }
}))
vi.mock('./use-bot-sessions', () => ({
  useBotSessions: () => mocks.sessions
}))
vi.mock('./bot-tab-actions', () => ({
  resolveBotActiveTabId: () => mocks.sessions.activeTabId
}))
vi.mock('../terminal-pane/TerminalPane', () => ({
  default: ({ tabId }: { tabId: string }) => <div data-testid="terminal-pane" data-tab={tabId} />
}))
vi.mock('../terminal-pane/terminal-parked-tab-watchers', () => ({
  shouldDeferParkedPtyExitTabClose: () => false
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
  mocks.sessions.tabs = [
    { id: 't1', title: 'Claude', worktreeId: '__orca_bot__', createdAt: 1, sortOrder: 0 } as TerminalTab,
    { id: 't2', title: 'Codex', worktreeId: '__orca_bot__', createdAt: 2, sortOrder: 1 } as TerminalTab
  ]
  mocks.sessions.activeTabId = 't1'
  mocks.sessions.lifecycleByTabId = {}
  mocks.sessions.pendingCloseTabId = null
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
})
