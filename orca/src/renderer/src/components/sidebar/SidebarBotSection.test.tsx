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

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

let root: Root | null = null
let container: HTMLDivElement | null = null

function setState(overrides: Record<string, unknown> = {}): void {
  mocks.state = {
    activeView: 'terminal',
    openBotPage: mocks.openBotPage,
    updateSettings: mocks.updateSettings,
    settings: { showBotSection: true },
    tabsByWorktree: {
      __orca_bot__: [{ id: 't1', title: 'BOT 1', worktreeId: '__orca_bot__', createdAt: 1, sortOrder: 0 }]
    },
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

beforeEach(() => {
  mocks.openBotPage.mockClear()
  mocks.updateSettings.mockClear()
  setState()
})

afterEach(() => {
  act(() => root?.unmount())
  root = null
  container?.remove()
  container = null
  Reflect.deleteProperty(globalThis, '__ORCA_WEB_CLIENT__')
})

describe('SidebarBotSection', () => {
  it('opens BOT from the section and shows tab count without a title-row plus button', () => {
    renderSection()
    const buttons = Array.from(container!.querySelectorAll<HTMLButtonElement>('button'))
    const botButton = buttons.find((button) => button.textContent?.trim() === 'BOT')
    expect(botButton).toBeDefined()
    expect(buttons.some((button) => /new/i.test(button.getAttribute('aria-label') ?? ''))).toBe(false)
    expect(container!.textContent).toContain('1')

    act(() => {
      botButton!.click()
    })
    expect(mocks.openBotPage).toHaveBeenCalledTimes(1)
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
