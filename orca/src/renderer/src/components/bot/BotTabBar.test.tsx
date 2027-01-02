// @vitest-environment happy-dom

import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TerminalTab } from '../../../../shared/terminal-tab-types'
import type { TuiAgent } from '../../../../shared/tui-agent'
import { BotTabBar } from './BotTabBar'

vi.mock('./BotNewTabMenu', () => ({
  BotNewTabMenu: ({
    onLaunchAgent
  }: {
    onLaunchAgent: (agent: TuiAgent) => void
  }): React.JSX.Element => (
    <button
      type="button"
      aria-label="New BOT session"
      className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent/50 hover:text-foreground"
      onClick={() => onLaunchAgent('claude')}
    />
  )
}))

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const tab = (id: string, title: string): TerminalTab =>
  ({ id, title, worktreeId: '__orca_bot__', createdAt: 1, sortOrder: 0 }) as TerminalTab

let root: Root | null = null
let container: HTMLDivElement | null = null

function render(props: React.ComponentProps<typeof BotTabBar>): void {
  if (!container) {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  }
  act(() => {
    root!.render(<BotTabBar {...props} />)
  })
}

afterEach(() => {
  act(() => root?.unmount())
  root = null
  container?.remove()
  container = null
})

describe('BotTabBar', () => {
  it('switches, creates, and confirms closing a running tab', () => {
    const onActivate = vi.fn()
    const onNewTab = vi.fn()
    const onRequestClose = vi.fn()
    const onConfirmClose = vi.fn()
    const onCancelClose = vi.fn()
    const baseProps = {
      tabs: [tab('t1', 'Claude'), tab('t2', 'Codex')],
      activeTabId: 't1',
      lifecycleByTabId: {},
      onActivate,
      onNewTab,
      onRequestClose,
      onConfirmClose,
      onCancelClose,
      onSetCustomTitle: vi.fn()
    }
    render({ ...baseProps, pendingCloseTabId: null })

    act(() => {
      container!.querySelector<HTMLButtonElement>('[data-bot-tab-id="t2"]')!.click()
      container!.querySelector<HTMLButtonElement>('[aria-label="New BOT session"]')!.click()
      container!.querySelector<HTMLButtonElement>('[aria-label="Close Claude"]')!.click()
    })
    expect(onActivate).toHaveBeenCalledWith('t2')
    expect(onNewTab).toHaveBeenCalledWith('claude')
    expect(onRequestClose).toHaveBeenCalledWith('t1')

    render({ ...baseProps, pendingCloseTabId: 't1' })
    expect(container!.querySelector('[role="alertdialog"]')).not.toBeNull()
    act(() => {
      container!.querySelector<HTMLButtonElement>('[role="alertdialog"] button:last-child')!.click()
    })
    expect(onConfirmClose).toHaveBeenCalledWith('t1')

    render({ ...baseProps, pendingCloseTabId: 't1' })
    act(() => {
      container!
        .querySelector<HTMLButtonElement>('[role="alertdialog"] button:first-child')!
        .click()
    })
    expect(onCancelClose).toHaveBeenCalled()
  })

  it('sizes the tab strip to its content while allowing horizontal overflow and keeping the + button pinned', () => {
    const noop = vi.fn()
    render({
      tabs: [],
      activeTabId: null,
      lifecycleByTabId: {},
      pendingCloseTabId: null,
      onActivate: noop,
      onNewTab: noop,
      onRequestClose: noop,
      onConfirmClose: noop,
      onCancelClose: noop,
      onSetCustomTitle: noop
    })

    const newTabButton = container!.querySelector<HTMLButtonElement>(
      '[aria-label="New BOT session"]'
    )!
    const tabList = newTabButton.previousElementSibling as HTMLDivElement
    expect(tabList.classList.contains('flex-[0_1_auto]')).toBe(true)
    expect(tabList.classList.contains('flex-1')).toBe(false)
    expect(tabList.classList.contains('min-w-0')).toBe(true)
    expect(tabList.classList.contains('overflow-x-auto')).toBe(true)
    expect(newTabButton.classList.contains('shrink-0')).toBe(true)
  })

  it('maps the lifecycle work state onto the tab dot and badges unread tabs', () => {
    const noop = vi.fn()
    render({
      tabs: [tab('t1', 'Claude'), tab('t2', 'Codex')],
      activeTabId: 't1',
      lifecycleByTabId: {
        t1: { view: 'hidden', pty: 'alive', agent: 'ready', work: 'done', unread: true },
        t2: { view: 'hidden', pty: 'alive', agent: 'ready', work: 'idle', unread: false }
      },
      pendingCloseTabId: null,
      onActivate: noop,
      onNewTab: noop,
      onRequestClose: noop,
      onConfirmClose: noop,
      onCancelClose: noop,
      onSetCustomTitle: noop
    })

    const doneTab = container!.querySelector<HTMLElement>('[data-bot-tab-id="t1"]')!
    expect(doneTab.querySelector('[aria-label="Done"]')).not.toBeNull()
    expect(doneTab.querySelector('[data-bot-tab-unread-alert]')).not.toBeNull()
    const idleTab = container!.querySelector<HTMLElement>('[data-bot-tab-id="t2"]')!
    expect(idleTab.querySelector('[aria-label="Idle"]')).not.toBeNull()
    expect(idleTab.querySelector('[data-bot-tab-unread-alert]')).toBeNull()
  })

  it('renders the resolved title info and renames on double-click + Enter', () => {
    const onSetCustomTitle = vi.fn()
    const onActivate = vi.fn()
    render({
      tabs: [tab('t1', 'raw title')],
      activeTabId: 't1',
      lifecycleByTabId: {},
      pendingCloseTabId: null,
      titleInfoByTabId: {
        t1: { label: 'Bound task', tooltip: 'Bound task · Edit x', seed: 'Bound task' }
      },
      onActivate,
      onNewTab: vi.fn(),
      onRequestClose: vi.fn(),
      onConfirmClose: vi.fn(),
      onCancelClose: vi.fn(),
      onSetCustomTitle
    })

    const tabButton = container!.querySelector<HTMLButtonElement>('[data-bot-tab-id="t1"]')!
    expect(tabButton.textContent).toContain('Bound task')
    expect(tabButton.getAttribute('title')).toBe('Bound task · Edit x')

    act(() => {
      tabButton.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    })
    const input = container!.querySelector<HTMLInputElement>('[data-tab-rename-input="true"]')!
    expect(input.value).toBe('Bound task')
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(input, 'My rename')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    act(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    expect(onSetCustomTitle).toHaveBeenCalledWith('t1', 'My rename')
  })

  it('pins trailing controls right, applies the right inset, and labels the empty strip BOT', () => {
    const noop = vi.fn()
    render({
      tabs: [],
      activeTabId: null,
      lifecycleByTabId: {},
      pendingCloseTabId: null,
      onActivate: noop,
      onNewTab: noop,
      onRequestClose: noop,
      onConfirmClose: noop,
      onCancelClose: noop,
      onSetCustomTitle: noop,
      rightInset: '12px',
      trailing: <div data-testid="bot-top-bar-controls" />
    })

    const row = container!.querySelector<HTMLElement>('[data-bot-tab-bar] > div')!
    expect(row.style.paddingRight).toBe('12px')
    expect(container!.textContent).toContain('BOT')
    const trailing = container!.querySelector('[data-testid="bot-top-bar-controls"]')
    expect(trailing).not.toBeNull()
    expect(trailing!.previousElementSibling?.classList.contains('flex-1')).toBe(true)
  })
})
