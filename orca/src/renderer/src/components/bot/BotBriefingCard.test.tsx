// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BotBriefing } from '../../../../shared/bot-briefing-types'

const mocks = vi.hoisted(() => ({
  state: {
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the hoisted fixture starts empty and tests assign a full BotBriefing before render.
    botBriefing: null as BotBriefing | null,
    botBriefingUnread: false,
    markBotBriefingRead: vi.fn(),
    applyBotBriefing: vi.fn(),
    openAutoEvolvePage: vi.fn(),
    openQuotaRoutingPage: vi.fn(),
    openBotPage: vi.fn(),
    revealWorktreeInSidebar: vi.fn(),
    setActiveWorktree: vi.fn(),
    activeView: 'bot',
    botDrawerOpen: false
  },
  deliverBotDraftText: vi.fn(),
  refreshBotBriefing: vi.fn()
}))

vi.mock('@/store', () => {
  const useAppStore = (select: (state: unknown) => unknown) =>
    select(mocks.state)
  useAppStore.getState = () => mocks.state
  return { useAppStore }
})
vi.mock('@/lib/send-to-bot', () => ({
  deliverBotDraftText: mocks.deliverBotDraftText
}))

import { BotBriefingCard } from './BotBriefingCard'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const BRIEFING: BotBriefing = {
  schemaVersion: 1,
  date: '2025-06-15',
  generatedAt: 1_750_000_000_000,
  sections: [
    {
      kind: 'auto-evolve',
      items: [
        {
          id: 'ae:summary',
          title: '0 tasks delivered · 2 decisions need you',
          tone: 'attention'
        },
        {
          id: 'ae:decision:d1',
          title: '#42 Ship the migration?',
          detail: 'o/r',
          tone: 'attention',
          target: { kind: 'auto-evolve', view: 'decisions', decisionKey: 'dec-1' }
        }
      ]
    },
    {
      kind: 'worktrees',
      items: [
        {
          id: 'wt:idle:a',
          title: 'Alpha',
          detail: 'linked PR #7 · idle 9d',
          target: { kind: 'worktree', worktreeId: 'r1::/a' }
        }
      ]
    },
    { kind: 'quota', items: [], unavailable: 'quota routing not configured' },
    { kind: 'bot-tasks', items: [] }
  ]
}

let root: Root | null = null
let container: HTMLDivElement | null = null

function render(isActive = true): void {
  if (!container) {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  }
  act(() => {
    root!.render(<BotBriefingCard isActive={isActive} />)
  })
}

async function clickButton(title: string): Promise<void> {
  const button = Array.from(container!.querySelectorAll('button')).find((entry) =>
    entry.getAttribute('title') === title
  )
  expect(button, title).toBeDefined()
  await act(async () => {
    button!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await Promise.resolve()
  })
}

beforeEach(() => {
  mocks.state.botBriefing = BRIEFING
  mocks.state.botBriefingUnread = false
  mocks.state.markBotBriefingRead.mockReset()
  mocks.state.applyBotBriefing.mockReset()
  mocks.state.openAutoEvolvePage.mockReset()
  mocks.state.openQuotaRoutingPage.mockReset()
  mocks.state.openBotPage.mockReset()
  mocks.state.revealWorktreeInSidebar.mockReset()
  mocks.state.setActiveWorktree.mockReset()
  mocks.deliverBotDraftText.mockReset()
  mocks.deliverBotDraftText.mockResolvedValue({ status: 'delivered', tabId: 't1' })
  mocks.refreshBotBriefing.mockReset()
  Reflect.set(window, 'api', {
    app: { refreshBotBriefing: mocks.refreshBotBriefing }
  })
})

afterEach(() => {
  act(() => root?.unmount())
  root = null
  container?.remove()
  container = null
  Reflect.deleteProperty(window, 'api')
})

describe('BotBriefingCard', () => {
  it('renders all four sections and marks the briefing read on view', () => {
    render()
    const text = container!.textContent ?? ''
    for (const label of ['Auto Evolve', 'Worktrees', 'Quota Routing', 'BOT Tasks']) {
      expect(text).toContain(label)
    }
    expect(text).toContain('#42 Ship the migration?')
    expect(text).toContain('Unavailable')
    expect(mocks.state.markBotBriefingRead).toHaveBeenCalled()
  })

  it('deep-links an auto-evolve decision through the store navigation', async () => {
    render()
    await clickButton('Open')
    expect(mocks.state.openAutoEvolvePage).toHaveBeenCalledWith({
      view: 'decisions',
      decisionKey: 'dec-1'
    })
  })

  it('deep-links a worktree item to the sidebar reveal + activation', async () => {
    render()
    const buttons = Array.from(container!.querySelectorAll('button[title="Open"]'))
    expect(buttons.length).toBe(2)
    await act(async () => {
      buttons[1]!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await Promise.resolve()
    })
    expect(mocks.state.revealWorktreeInSidebar).toHaveBeenCalledWith('r1::/a')
    expect(mocks.state.setActiveWorktree).toHaveBeenCalledWith('r1::/a')
  })

  it('sends a briefing item to the current BOT conversation as a draft', async () => {
    render()
    const itemRow = Array.from(container!.querySelectorAll('li')).find((entry) =>
      entry.textContent?.includes('#42 Ship the migration?')
    )
    expect(itemRow).toBeDefined()
    const send = itemRow!.querySelector('button[title="Send to current BOT conversation"]')
    expect(send).toBeDefined()
    await act(async () => {
      send!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await Promise.resolve()
    })
    expect(mocks.deliverBotDraftText).toHaveBeenCalledTimes(1)
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: deliverBotDraftText is mocked to resolve a string first argument.
    const draft = mocks.deliverBotDraftText.mock.calls[0]?.[0] as string
    expect(draft).toContain('2025-06-15')
    expect(draft).toContain('#42 Ship the migration?')
  })

  it('refresh pulls a new briefing through IPC and applies it unread=false', async () => {
    const next = { ...BRIEFING, generatedAt: BRIEFING.generatedAt + 1 }
    mocks.refreshBotBriefing.mockResolvedValue(next)
    render()
    const refresh = Array.from(container!.querySelectorAll('button')).find((entry) =>
      entry.textContent?.includes('Refresh')
    )
    expect(refresh).toBeDefined()
    await act(async () => {
      refresh!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(mocks.refreshBotBriefing).toHaveBeenCalledTimes(1)
    expect(mocks.state.applyBotBriefing).toHaveBeenCalledWith(next, false)
  })

  it('does not mark read while hidden, and marks read once active', () => {
    render(false)
    expect(mocks.state.markBotBriefingRead).not.toHaveBeenCalled()
    render(true)
    expect(mocks.state.markBotBriefingRead).toHaveBeenCalled()
  })

  it('collapses and expands the section list', () => {
    render()
    const toggle = container!.querySelector('button[aria-expanded]')
    expect(toggle?.getAttribute('aria-expanded')).toBe('true')
    act(() => {
      toggle!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    expect(container!.querySelector('button[aria-expanded]')?.getAttribute('aria-expanded')).toBe('false')
    expect(container!.textContent).not.toContain('#42 Ship the migration?')
  })
})
