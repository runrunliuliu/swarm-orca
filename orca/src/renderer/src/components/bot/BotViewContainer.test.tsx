// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TerminalTab } from '../../../../shared/terminal-tab-types'
import type { BotBriefing } from '../../../../shared/bot-briefing-types'
import { BOT_REQUEST_CLOSE_TAB_EVENT } from '@/lib/bot-events'

const mocks = vi.hoisted(() => {
  type LaunchNotice = {
    kind: 'unavailable' | 'restart-failed'
    reason?: string
    detail?: string | null
  }
  const sessions: {
    tabs: TerminalTab[]
    activeTabId: string | null
    lifecycleByTabId: Record<string, unknown>
    pendingCloseTabId: string | null
    pendingRestartTabId: string | null
    restartingTabId: string | null
    launchNotice: LaunchNotice | null
    createTab: ReturnType<typeof vi.fn>
    activateTab: ReturnType<typeof vi.fn>
    switchTab: ReturnType<typeof vi.fn>
    requestClose: ReturnType<typeof vi.fn>
    confirmClose: ReturnType<typeof vi.fn>
    cancelClose: ReturnType<typeof vi.fn>
    requestRestart: ReturnType<typeof vi.fn>
    confirmRestart: ReturnType<typeof vi.fn>
    cancelRestart: ReturnType<typeof vi.fn>
  } = {
    tabs: [],
    activeTabId: null,
    lifecycleByTabId: {},
    pendingCloseTabId: null,
    pendingRestartTabId: null,
    restartingTabId: null,
    launchNotice: null,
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
  const state: {
    activeView: string
    keybindings: Record<string, unknown>
    settings: { terminalShortcutPolicy: string; botCwd?: string }
    repos: unknown[]
    worktreesByRepo: Record<string, unknown[]>
    tabsByWorktree: Record<string, TerminalTab[]>
    pendingStartupByTabId: Record<string, unknown>
    terminalLayoutsByTabId: Record<string, unknown>
    consumeSuppressedPtyExit: ReturnType<typeof vi.fn>
    markUnverifiedPtyLoss: ReturnType<typeof vi.fn>
    consumeTabStartupCommand: ReturnType<typeof vi.fn>
    clearTabPtyId: ReturnType<typeof vi.fn>
    setTabLayout: ReturnType<typeof vi.fn>
    botDrawerWidth: number
    botBriefing: BotBriefing | null
    botBriefingUnread: boolean
    markBotBriefingRead: ReturnType<typeof vi.fn>
    setBotViewPresentation: ReturnType<typeof vi.fn>
    setBotDrawerWidth: ReturnType<typeof vi.fn>
  } = {
    activeView: 'bot',
    botDrawerWidth: 480,
    botBriefing: null,
    botBriefingUnread: false,
    markBotBriefingRead: vi.fn(),
    setBotViewPresentation: vi.fn(),
    setBotDrawerWidth: vi.fn(),
    keybindings: {},
    settings: { terminalShortcutPolicy: 'orca-first' },
    repos: [],
    worktreesByRepo: {},
    tabsByWorktree: {},
    pendingStartupByTabId: {},
    terminalLayoutsByTabId: {},
    consumeSuppressedPtyExit: vi.fn(() => false),
    markUnverifiedPtyLoss: vi.fn(),
    consumeTabStartupCommand: vi.fn(),
    clearTabPtyId: vi.fn(),
    setTabLayout: vi.fn()
  }
  return {
    closeTerminalTab: vi.fn(),
    focusTerminalTabSurface: vi.fn(),
    terminalPanePropsByTabId: new Map<
      string,
      { tabId: string; onPtyExit?: (ptyId: string, exitCode?: number) => void }
    >(),
    state,
    sessions
  }
})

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

import { SYNC_FIT_PANES_EVENT } from '@/constants/terminal'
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
  mocks.state.setBotViewPresentation.mockClear()
  mocks.state.setBotDrawerWidth.mockClear()
  mocks.state.markBotBriefingRead.mockClear()
  mocks.state.botDrawerWidth = 480
  mocks.state.botBriefing = null
  mocks.state.botBriefingUnread = false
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
  mocks.sessions.launchNotice = null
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
  it('refits without remounting the active terminal on both drawer transitions', async () => {
    act(() => root!.render(<BotViewContainer isActive presentation="fullscreen" />))
    const pane = container!.querySelector('[data-tab="t1"]')!
    const toggle = Array.from(container!.querySelectorAll('button')).find(
      (b) => b.textContent === 'Memory'
    )!
    const fit = vi.fn()
    const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
    await frame()
    window.addEventListener(SYNC_FIT_PANES_EVENT, fit)
    try {
      for (const expanded of ['true', 'false']) {
        act(() => toggle.click())
        await frame()
        expect(toggle.getAttribute('aria-expanded')).toBe(expanded)
        expect(container!.querySelector('[data-tab="t1"]')).toBe(pane)
        expect(fit).toHaveBeenCalledOnce()
        fit.mockClear()
      }
    } finally {
      window.removeEventListener(SYNC_FIT_PANES_EVENT, fit)
    }
  })

  it('hides with hidden+inert+aria-hidden without unmounting terminal panes when switching views', () => {
    act(() => {
      root!.render(<BotViewContainer isActive presentation="fullscreen" />)
    })
    const view = container!.querySelector<HTMLDivElement>('[data-bot-view-container]')!
    const panesBefore = Array.from(container!.querySelectorAll('[data-testid="terminal-pane"]'))
    expect(view.classList.contains('hidden')).toBe(false)
    expect(view.getAttribute('aria-hidden')).toBe('false')
    expect(panesBefore).toHaveLength(2)

    act(() => {
      root!.render(<BotViewContainer isActive={false} presentation="fullscreen" />)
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
      root!.render(<BotViewContainer isActive presentation="fullscreen" />)
    })
    expect(container!.querySelector<HTMLDivElement>('[data-bot-view-container]')).toBe(view)
    expect(view.getAttribute('aria-hidden')).toBe('false')
  })

  it('keeps the tab mounted on normal PTY exit while clearing liveness state', () => {
    act(() => {
      root!.render(<BotViewContainer isActive presentation="fullscreen" />)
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
      root!.render(<BotViewContainer isActive presentation="fullscreen" />)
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

  it('shows a dismissible notice when a restart on a live tab ends unavailable', () => {
    mocks.sessions.launchNotice = {
      kind: 'unavailable',
      reason: 'routing-unavailable',
      detail: 'claude_pool cooldown 30s'
    }
    act(() => {
      root!.render(<BotViewContainer isActive presentation="fullscreen" />)
    })
    // The running tab stays mounted and the reason is visible above it.
    expect(container!.textContent).toContain('claude_pool cooldown 30s')
    expect(container!.querySelectorAll('[data-testid="terminal-pane"]')).toHaveLength(2)

    const dismiss = container!.querySelector('button[aria-label="Dismiss"]')!
    act(() => {
      dismiss.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    expect(container!.textContent).not.toContain('claude_pool cooldown 30s')
    expect(container!.querySelectorAll('[data-testid="terminal-pane"]')).toHaveLength(2)
  })

  it('shows a restart-failed notice without the routing shortcuts', () => {
    mocks.sessions.launchNotice = { kind: 'restart-failed' }
    act(() => {
      root!.render(<BotViewContainer isActive presentation="fullscreen" />)
    })
    expect(container!.textContent).toContain('could not be restarted')
    expect(container!.querySelector('button[aria-label="Open Quota Routing"]')).toBeNull()
  })
})

describe('BotViewContainer briefing popover', () => {
  it('auto-opens for an unread briefing and marks it read while active', async () => {
    mocks.state.botBriefing = {
      schemaVersion: 1,
      date: '2025-06-15',
      generatedAt: 1,
      sections: []
    }
    mocks.state.botBriefingUnread = true
    act(() => {
      root!.render(<BotViewContainer isActive presentation="fullscreen" />)
    })
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))

    expect(document.body.querySelector('[data-bot-briefing-card]')).not.toBeNull()
    expect(mocks.state.markBotBriefingRead).toHaveBeenCalled()
  })

  it('shows the unread dot on the capsule without opening while inactive', () => {
    mocks.state.botBriefing = {
      schemaVersion: 1,
      date: '2025-06-15',
      generatedAt: 1,
      sections: []
    }
    mocks.state.botBriefingUnread = true
    act(() => {
      root!.render(<BotViewContainer isActive={false} presentation="fullscreen" />)
    })

    expect(container!.querySelector('[data-bot-briefing-unread]')).not.toBeNull()
    expect(document.body.querySelector('[data-bot-briefing-card]')).toBeNull()
    expect(mocks.state.markBotBriefingRead).not.toHaveBeenCalled()
  })
})

describe('BotViewContainer drawer presentation', () => {
  const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))

  it('renders the docked drawer at the persisted width with resize + presentation controls', async () => {
    act(() => {
      root!.render(<BotViewContainer isActive presentation="drawer" />)
    })
    await frame()
    const view = container!.querySelector<HTMLDivElement>('[data-bot-view-container]')!
    expect(view.style.width).toBe('480px')
    expect(view.classList.contains('border-l')).toBe(true)
    expect(container!.querySelector('[role="separator"]')).not.toBeNull()
    expect(container!.querySelector('[data-bot-tab-bar]')).not.toBeNull()
    expect(container!.querySelector('[data-bot-header-bar]')).not.toBeNull()
    expect(container!.querySelector('[data-bot-briefing-card]')).toBeNull()
    expect(
      container!.querySelector('button[aria-label="Daily briefing"]')
    ).not.toBeNull()
    // Why: the drawer keeps the project column mounted beside it — panes stay live.
    expect(container!.querySelectorAll('[data-testid="terminal-pane"]')).toHaveLength(2)
  })

  it('routes the chrome buttons to the presentation actions', () => {
    act(() => {
      root!.render(<BotViewContainer isActive presentation="drawer" />)
    })
    const click = (label: string): void => {
      const button = container!.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!
      act(() => {
        button.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      })
    }
    click('Expand BOT to fullscreen')
    expect(mocks.state.setBotViewPresentation).toHaveBeenLastCalledWith('fullscreen')
    click('Hide BOT')
    expect(mocks.state.setBotViewPresentation).toHaveBeenLastCalledWith('hidden')

    act(() => {
      root!.render(<BotViewContainer isActive presentation="fullscreen" />)
    })
    click('Dock BOT as side drawer')
    expect(mocks.state.setBotViewPresentation).toHaveBeenLastCalledWith('drawer')
  })

  it('refits panes when the drawer width changes without remounting', async () => {
    act(() => {
      root!.render(<BotViewContainer isActive presentation="drawer" />)
    })
    const pane = container!.querySelector('[data-tab="t1"]')!
    const fit = vi.fn()
    window.addEventListener(SYNC_FIT_PANES_EVENT, fit)
    try {
      await frame()
      fit.mockClear()
      mocks.state.botDrawerWidth = 560
      act(() => {
        root!.render(<BotViewContainer isActive presentation="drawer" />)
      })
      await frame()
      expect(fit).toHaveBeenCalled()
      expect(container!.querySelector('[data-tab="t1"]')).toBe(pane)
    } finally {
      window.removeEventListener(SYNC_FIT_PANES_EVENT, fit)
    }
  })
})
