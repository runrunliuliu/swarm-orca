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

  it('prioritizes waiting, working and unread completion across BOT tabs', () => {
    const status = (id: string, state: string) => ({
      paneKey: `${id}:11111111-1111-4111-8111-111111111111`,
      state,
      updatedAt: Date.now(),
      stateStartedAt: Date.now(),
      stateHistory: [],
      prompt: '',
      agentType: 'claude'
    })
    const done = status('t1', 'done')
    const working = status('t2', 'working')
    const waiting = status('t3', 'waiting')
    setState({
      tabsByWorktree: { __orca_bot__: ['t3', 't1', 't2'].map((id) => ({ ...BOT_TAB, id })) },
      ptyIdsByTabId: { t1: ['pty-1'], t2: ['pty-2'], t3: ['pty-3'] },
      unreadAgentCompletionPanes: { [done.paneKey]: 'agent-completion' }
    })
    for (const [entries, label] of [
      [[done, working, waiting], 'Waiting for input'],
      [[done, working], 'Working'],
      [[done], 'Done']
    ] as const) {
      mocks.state.agentStatusByPaneKey = Object.fromEntries(entries.map((e) => [e.paneKey, e]))
      renderSection()
      expect(entryCard().querySelector(`[aria-label="${label}"]`)).not.toBeNull()
    }

    mocks.state.activeView = 'bot'
    renderSection()
    expect(entryCard().querySelector('[aria-label="Done"]')).not.toBeNull()
    // A read completion keeps its check while the fresh status row lasts (#839).
    mocks.state.unreadAgentCompletionPanes = {}
    renderSection()
    expect(entryCard().querySelector('[aria-label="Done"]')).not.toBeNull()
    mocks.state.agentStatusByPaneKey = {}
    renderSection()
    expect(entryCard().querySelector('[aria-label="Idle"]')).not.toBeNull()
  })

  it('badges unread completions with an amber alert beside the done check, clearing on read', () => {
    const paneKey = 't1:11111111-1111-4111-8111-111111111111'
    mocks.state.unreadAgentCompletionPanes = { [paneKey]: 'agent-completion' }
    renderSection()
    let slot = entryCard().querySelector<HTMLElement>('[data-bot-status-slot]')!
    expect(slot.querySelector('[data-bot-unread-alert]')).not.toBeNull()
    expect(slot.querySelector('[aria-label="Done"]')).not.toBeNull()

    mocks.state.unreadAgentCompletionPanes = {}
    mocks.state.agentStatusByPaneKey = {
      [paneKey]: {
        paneKey,
        state: 'done',
        updatedAt: Date.now(),
        stateStartedAt: Date.now(),
        stateHistory: [],
        prompt: '',
        agentType: 'claude'
      }
    }
    renderSection()
    slot = entryCard().querySelector<HTMLElement>('[data-bot-status-slot]')!
    expect(slot.querySelector('[data-bot-unread-alert]')).toBeNull()
    expect(slot.querySelector('[aria-label="Done"]')).not.toBeNull()
  })

  it('shows only the unread badge when the briefing is unread and no session runs', () => {
    setState({
      tabsByWorktree: { __orca_bot__: [] },
      ptyIdsByTabId: {},
      botBriefingUnread: true
    })
    renderSection()
    const slot = entryCard().querySelector<HTMLElement>('[data-bot-status-slot]')!
    expect(slot.querySelector('[data-bot-unread-alert]')).not.toBeNull()
    expect(slot.querySelector('[aria-label]')).toBeNull()
  })

  it('yields the unread badge to working and waiting states', () => {
    const paneKey = 't1:11111111-1111-4111-8111-111111111111'
    mocks.state.unreadAgentCompletionPanes = { [paneKey]: 'agent-completion' }
    mocks.state.agentStatusByPaneKey = {
      [paneKey]: {
        paneKey,
        state: 'working',
        updatedAt: Date.now(),
        stateStartedAt: Date.now(),
        stateHistory: [],
        prompt: '',
        agentType: 'claude'
      }
    }
    renderSection()
    expect(entryCard().querySelector('[aria-label="Working"]')).not.toBeNull()
    expect(entryCard().querySelector('[data-bot-unread-alert]')).toBeNull()
  })

  it('does not let an exited session inflate the live status dot', () => {
    const donePaneKey = 't1:11111111-1111-4111-8111-111111111111'
    setState({
      tabsByWorktree: {
        __orca_bot__: [
          { ...BOT_TAB, id: 't1' },
          { ...BOT_TAB, id: 't2' }
        ]
      },
      ptyIdsByTabId: { t2: ['pty-2'] },
      agentStatusByPaneKey: {
        [donePaneKey]: {
          paneKey: donePaneKey,
          state: 'done',
          updatedAt: Date.now(),
          stateStartedAt: Date.now(),
          stateHistory: [],
          prompt: '',
          agentType: 'claude'
        }
      }
    })
    renderSection()
    const card = entryCard()
    expect(card.querySelector('[aria-label="Idle"]')).not.toBeNull()
    expect(card.querySelector('[aria-label="Done"]')).toBeNull()
  })

  it('ranks a failed session above working ones across tabs', () => {
    const failedPaneKey = 't1:11111111-1111-4111-8111-111111111111'
    const workingPaneKey = 't2:22222222-2222-4222-8222-222222222222'
    const entry = (paneKey: string, extra: Record<string, unknown>) => ({
      paneKey,
      state: 'done',
      updatedAt: Date.now(),
      stateStartedAt: Date.now(),
      stateHistory: [],
      prompt: '',
      agentType: 'claude',
      ...extra
    })
    setState({
      tabsByWorktree: {
        __orca_bot__: [
          { ...BOT_TAB, id: 't1' },
          { ...BOT_TAB, id: 't2' }
        ]
      },
      ptyIdsByTabId: { t1: ['pty-1'], t2: ['pty-2'] },
      agentStatusByPaneKey: {
        [failedPaneKey]: entry(failedPaneKey, {
          mainAgent: { state: 'done', outcome: 'failure' }
        }),
        [workingPaneKey]: entry(workingPaneKey, { state: 'working' })
      }
    })
    renderSection()
    const card = entryCard()
    expect(card.querySelector('[aria-label="Failed"]')).not.toBeNull()
    expect(card.querySelector('[aria-label="Working"]')).toBeNull()
  })

  it('shows no status dot when every BOT PTY has exited', () => {
    setState({ ptyIdsByTabId: {} })
    renderSection()
    expect(container!.querySelector('[aria-label="Idle"]')).toBeNull()
    expect(container!.querySelector('[aria-label="Working"]')).toBeNull()
  })

  it('renders the run status in the reserved left slot ahead of the BOT icon', () => {
    const paneKey = 't1:11111111-1111-4111-8111-111111111111'
    mocks.state.agentStatusByPaneKey = {
      [paneKey]: {
        paneKey,
        state: 'working',
        updatedAt: Date.now(),
        stateStartedAt: Date.now(),
        stateHistory: [],
        prompt: '',
        agentType: 'claude'
      }
    }
    renderSection()
    const card = entryCard()
    const slot = card.querySelector<HTMLElement>('[data-bot-status-slot]')
    expect(slot).not.toBeNull()
    expect(slot!.querySelector('[aria-label="Working"]')).not.toBeNull()
    const botIcon = card.querySelector('svg.lucide-bot')
    expect(botIcon).not.toBeNull()
    expect(slot!.compareDocumentPosition(botIcon!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(card.querySelectorAll('[aria-label="Working"]')).toHaveLength(1)
  })

  it('keeps the left status slot reserved when no BOT session is running', () => {
    setState({ ptyIdsByTabId: {} })
    renderSection()
    const card = entryCard()
    const slot = card.querySelector<HTMLElement>('[data-bot-status-slot]')
    expect(slot).not.toBeNull()
    expect(slot!.querySelector('[aria-label]')).toBeNull()
    expect(card.firstElementChild).toBe(slot)
  })

  it('stays borderless until the BOT view is active, then shows the selected frame', () => {
    renderSection()
    let card = entryCard()
    expect(card.className).toContain('border-transparent')
    expect(card.className).not.toContain('border-worktree-sidebar-border')
    expect(card.getAttribute('aria-current')).toBeNull()

    mocks.state.activeView = 'bot'
    renderSection()
    card = entryCard()
    expect(card.className).toContain('border-worktree-sidebar-border')
    expect(card.className).toContain('bg-worktree-sidebar-accent')
    expect(card.getAttribute('aria-current')).toBe('page')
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

  it('stays hidden when disabled in settings', () => {
    setState({ settings: { showBotSection: false } })
    renderSection()
    expect(container!.textContent).toBe('')
  })

  it('renders for paired web clients, whose BOT sessions live on the host', () => {
    Reflect.set(globalThis, '__ORCA_WEB_CLIENT__', true)
    renderSection()
    expect(container!.textContent).not.toBe('')
  })
})
