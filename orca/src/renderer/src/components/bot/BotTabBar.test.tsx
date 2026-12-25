// @vitest-environment happy-dom

import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TerminalTab } from '../../../../shared/terminal-tab-types'
import { BotTabBar } from './BotTabBar'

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
      onCancelClose
    }
    render({ ...baseProps, pendingCloseTabId: null })

    act(() => {
      container!.querySelector<HTMLButtonElement>('[data-bot-tab-id="t2"]')!.click()
      container!.querySelector<HTMLButtonElement>('[aria-label="New BOT session"]')!.click()
      container!.querySelector<HTMLButtonElement>('[aria-label="Close Claude"]')!.click()
    })
    expect(onActivate).toHaveBeenCalledWith('t2')
    expect(onNewTab).toHaveBeenCalledTimes(1)
    expect(onRequestClose).toHaveBeenCalledWith('t1')

    render({ ...baseProps, pendingCloseTabId: 't1' })
    expect(container!.querySelector('[role="alertdialog"]')).not.toBeNull()
    act(() => {
      container!.querySelector<HTMLButtonElement>('[role="alertdialog"] button:last-child')!.click()
    })
    expect(onConfirmClose).toHaveBeenCalledWith('t1')

    render({ ...baseProps, pendingCloseTabId: 't1' })
    act(() => {
      container!.querySelector<HTMLButtonElement>('[role="alertdialog"] button:first-child')!.click()
    })
    expect(onCancelClose).toHaveBeenCalled()
  })
})
