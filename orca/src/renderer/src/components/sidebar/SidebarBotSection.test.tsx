// @vitest-environment happy-dom

import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  state: {} as Record<string, unknown>,
  openBotPage: vi.fn(),
  updateSettings: vi.fn()
}))

vi.mock('@/store', () => ({
  useAppStore: (selector: (state: Record<string, unknown>) => unknown) => selector(mocks.state)
}))

vi.mock('@/components/ui/context-menu', () => ({
  ContextMenu: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  ContextMenuTrigger: ({ children }: { children: ReactNode }) => <>{children}</>,
  ContextMenuContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  ContextMenuItem: ({ children, onSelect }: { children: ReactNode; onSelect?: () => void }) => (
    <button type="button" onClick={onSelect}>
      {children}
    </button>
  )
}))

import SidebarBotSection from './SidebarBotSection'
import { recordBotTabLaunchInfo, resetBotTabLaunchInfoForTests } from '../bot/bot-tab-launch-info'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

let root: Root | null = null
let container: HTMLDivElement | null = null

const BOT_TAB = {
  id: 't1',
  title: 'BOT 1',
  worktreeId: '__orca_bot__',
  createdAt: 1,
  sortOrder: 0
}

function setState(overrides: Record<string, unknown> = {}): void {
  mocks.state = {
    activeView: 'terminal',
    openBotPage: mocks.openBotPage,
    updateSettings: mocks.updateSettings,
    settings: { showBotSection: true },
    tabsByWorktree: {
      __orca_bot__: [BOT_TAB]
    },
    activeTabIdByWorktree: { __orca_bot__: 't1' },
    groupsByWorktree: {},
    activeGroupIdByWorktree: {},
    unifiedTabsByWorktree: {},
    ptyIdsByTabId: { t1: ['pty-1'] },
    terminalLayoutsByTabId: {},
    pendingStartupByTabId: {},
    agentStatusByPaneKey: {},
    agentStatusEpoch: 0,
    runtimePaneTitlesByTabId: {},
    ...overrides
  }
}

function renderSection(): void {
  if (!container) {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  }
  act(() => {
    root!.render(<SidebarBotSection />)
  })
}

function entryCard(): HTMLButtonElement {
  const card = container!.querySelector<HTMLButtonElement>('[data-bot-entry-card]')
  expect(card).not.toBeNull()
  return card!
}

beforeEach(() => {
  mocks.openBotPage.mockClear()
  mocks.updateSettings.mockClear()
  resetBotTabLaunchInfoForTests()
  setState()
})

afterEach(() => {
  act(() => root?.unmount())
  root = null
  container?.remove()
  container = null
  resetBotTabLaunchInfoForTests()
  Reflect.deleteProperty(globalThis, '__ORCA_WEB_CLIENT__')
})

describe('SidebarBotSection', () => {
  it('renders the BOT group title and entry card, opens BOT on click, and shows the tab count', () => {
    renderSection()
    expect(
      container!.querySelector('[data-sidebar-section-title="bot"]')?.textContent?.trim()
    ).toBe('BOT')
    const card = entryCard()
    expect(card.textContent).toContain('Deep Agent BOT')
    expect(card.textContent).toContain('1')
    expect(
      Array.from(container!.querySelectorAll('button')).some((button) =>
        /new/i.test(button.getAttribute('aria-label') ?? '')
      )
    ).toBe(false)

    act(() => {
      card.click()
    })
    expect(mocks.openBotPage).toHaveBeenCalledTimes(1)
  })

  it('summarizes the active tab agent, model and tier in the card subtitle', () => {
    recordBotTabLaunchInfo('t1', {
      agent: 'claude',
      model: 'claude-opus-4-5',
      tier: 'heavy',
      poolId: null,
      candidateId: null,
      candidate: null,
      pool: null,
      degradedReason: null
    })
    renderSection()
    expect(entryCard().textContent).toContain('Claude · claude-opus-4-5 · heavy')
  })

  it('falls back to the active tab title, then to the start hint', () => {
    setState({
      tabsByWorktree: {
        __orca_bot__: [{ ...BOT_TAB, customTitle: 'Fix the flake' }]
      }
    })
    renderSection()
    expect(entryCard().textContent).toContain('Fix the flake')

    setState({ tabsByWorktree: { __orca_bot__: [] }, ptyIdsByTabId: {} })
    renderSection()
    expect(entryCard().textContent).toContain('Click to start')
    expect(entryCard().textContent).not.toContain('·')
  })

  it('shows a stable running dot for live sessions and working/waiting states', () => {
    renderSection()
    expect(container!.querySelector('[aria-label="Idle"]')).not.toBeNull()

    const now = Date.now()
    setState({
      agentStatusByPaneKey: {
        't1:11111111-1111-4111-8111-111111111111': {
          paneKey: 't1:11111111-1111-4111-8111-111111111111',
          state: 'working',
          prompt: '',
          updatedAt: now,
          stateStartedAt: now,
          stateHistory: [],
          agentType: 'claude'
        }
      }
    })
    renderSection()
    expect(container!.querySelector('[aria-label="Working"]')).not.toBeNull()
  })

  it('shows no status dot when every BOT PTY has exited', () => {
    setState({ ptyIdsByTabId: {} })
    renderSection()
    expect(container!.querySelector('[aria-label="Idle"]')).toBeNull()
    expect(container!.querySelector('[aria-label="Working"]')).toBeNull()
  })

  it('hides the section from its context menu', () => {
    renderSection()
    const hideButton = Array.from(container!.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.includes('Hide from sidebar')
    )
    expect(hideButton).toBeDefined()
    act(() => {
      hideButton!.click()
    })
    expect(mocks.updateSettings).toHaveBeenCalledWith({ showBotSection: false })
  })

  it('stays hidden when disabled in settings or in a paired web client', () => {
    setState({ settings: { showBotSection: false } })
    renderSection()
    expect(container!.textContent).toBe('')

    setState()
    Reflect.set(globalThis, '__ORCA_WEB_CLIENT__', true)
    renderSection()
    expect(container!.textContent).toBe('')
  })
})
