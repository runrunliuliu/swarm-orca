// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TerminalTab } from '../../../../shared/terminal-tab-types'

const mocks = vi.hoisted(() => ({
  state: {} as Record<string, unknown>,
  createBotTab: vi.fn(
    async (): Promise<{
      status: string
      tab: TerminalTab | null
      target?: { kind: string; reason: string; detail: string | null }
    }> => ({ status: 'created', tab: null })
  ),
  closeBotTabNow: vi.fn(),
  restartBotTab: vi.fn(
    async (): Promise<{
      status: string
      tab: TerminalTab | null
      target?: { kind: string; reason: string; detail: string | null }
    }> => ({ status: 'restarted', tab: null })
  ),
  isBotTabRunning: vi.fn(
    (state: { ptyIdsByTabId?: Record<string, string[]> }, tabId: string) =>
      (state.ptyIdsByTabId?.[tabId]?.length ?? 0) > 0
  )
}))

vi.mock('@/store', () => {
  const useAppStore = (selector: (state: Record<string, unknown>) => unknown) => selector(mocks.state)
  useAppStore.getState = () => mocks.state
  return { useAppStore }
})

vi.mock('./bot-tab-actions', () => ({
  EMPTY_BOT_TABS: [],
  activateBotTab: vi.fn(),
  closeBotTabNow: mocks.closeBotTabNow,
  createBotTab: mocks.createBotTab,
  restartBotTab: mocks.restartBotTab,
  isBotTabRunning: mocks.isBotTabRunning,
  resolveBotActiveTabId: (state: { activeTabIdByWorktree?: Record<string, string | null> }) =>
    state.activeTabIdByWorktree?.__orca_bot__ ?? null,
  selectBotTabs: (state: { tabsByWorktree?: Record<string, TerminalTab[]> }) =>
    state.tabsByWorktree?.__orca_bot__ ?? [],
  switchBotTab: vi.fn()
}))

vi.mock('./bot-tab-relay', () => ({
  relayBotTab: vi.fn()
}))

import { useBotSessions } from './use-bot-sessions'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const tab = {
  id: 't1',
  title: 'BOT',
  worktreeId: '__orca_bot__',
  createdAt: 1,
  sortOrder: 0
} as TerminalTab

let root: Root | null = null
let container: HTMLDivElement | null = null
let sessions: ReturnType<typeof useBotSessions> | null = null

function Harness({ isActive }: { isActive: boolean }): React.JSX.Element {
  sessions = useBotSessions(isActive)
  return (
    <div
      data-tabs={sessions.tabs.length}
      data-pending={sessions.pendingCloseTabId ?? ''}
    />
  )
}

function baseState(tabs: TerminalTab[], ptyIdsByTabId: Record<string, string[]> = {}) {
  return {
    tabsByWorktree: { __orca_bot__: tabs },
    activeTabIdByWorktree: { __orca_bot__: tabs[0]?.id ?? null },
    groupsByWorktree: {},
    activeGroupIdByWorktree: {},
    unifiedTabsByWorktree: {},
    ptyIdsByTabId,
    terminalLayoutsByTabId: {},
    pendingStartupByTabId: {},
    agentStatusByPaneKey: {},
    agentStatusEpoch: 0,
    runtimePaneTitlesByTabId: {}
  }
}

function render(isActive: boolean): void {
  if (!container) {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  }
  act(() => {
    root!.render(<Harness isActive={isActive} />)
  })
}

beforeEach(() => {
  mocks.createBotTab.mockClear()
  mocks.createBotTab.mockResolvedValue({ status: 'created', tab: null })
  mocks.closeBotTabNow.mockClear()
  mocks.restartBotTab.mockClear()
  mocks.isBotTabRunning.mockClear()
  mocks.state = baseState([])
})

afterEach(() => {
  act(() => root?.unmount())
  root = null
  container?.remove()
  container = null
  sessions = null
})

describe('useBotSessions', () => {
  it('auto-creates on entry, stays empty after closing all while active, and recreates after leaving and returning', () => {
    render(true)
    expect(mocks.createBotTab).toHaveBeenCalledTimes(1)

    mocks.state = baseState([tab])
    render(true)
    mocks.state = baseState([])
    render(true)
    expect(mocks.createBotTab).toHaveBeenCalledTimes(1)

    render(false)
    render(true)
    expect(mocks.createBotTab).toHaveBeenCalledTimes(2)
  })

  it('requires confirmation for a running tab and closes an exited tab directly', () => {
    mocks.state = baseState([tab], { t1: ['pty-1'] })
    render(true)

    act(() => {
      sessions!.requestClose('t1')
    })
    expect(mocks.closeBotTabNow).not.toHaveBeenCalled()
    expect(container!.querySelector('[data-pending]')!.getAttribute('data-pending')).toBe('t1')

    act(() => {
      sessions!.confirmClose('t1')
    })
    expect(mocks.closeBotTabNow).toHaveBeenCalledWith('t1')

    mocks.closeBotTabNow.mockClear()
    mocks.state = baseState([tab], {})
    render(true)
    act(() => {
      sessions!.requestClose('t1')
    })
    expect(mocks.closeBotTabNow).toHaveBeenCalledWith('t1')
  })

  it('requires confirmation before restarting a running tab and restarts an exited tab directly', async () => {
    mocks.state = baseState([tab], { t1: ['pty-1'] })
    render(true)

    act(() => {
      sessions!.requestRestart('t1')
    })
    expect(mocks.restartBotTab).not.toHaveBeenCalled()
    expect(sessions!.pendingRestartTabId).toBe('t1')

    await act(async () => {
      sessions!.confirmRestart('t1')
    })
    expect(mocks.restartBotTab).toHaveBeenCalledWith('t1')
    expect(sessions!.pendingRestartTabId).toBeNull()

    mocks.restartBotTab.mockClear()
    mocks.state = baseState([tab], {})
    render(true)
    await act(async () => {
      sessions!.requestRestart('t1')
    })
    expect(mocks.restartBotTab).toHaveBeenCalledWith('t1')
  })

  it('surfaces an unavailable launch target instead of creating a tab', async () => {
    mocks.createBotTab.mockResolvedValue({
      status: 'unavailable',
      tab: null,
      target: { kind: 'unavailable', reason: 'routing-unavailable', detail: 'cooldown' }
    })
    render(true)
    await act(async () => {
      await Promise.resolve()
    })
    expect(sessions!.launchNotice).toMatchObject({
      kind: 'unavailable',
      reason: 'routing-unavailable'
    })
  })

  it('ignores a second restart request while one is in flight', async () => {
    mocks.restartBotTab.mockImplementationOnce(() => new Promise<never>(() => {}))
    mocks.state = baseState([tab], {})
    render(true)

    act(() => {
      sessions!.requestRestart('t1')
      sessions!.requestRestart('t1')
    })
    await act(async () => {
      await Promise.resolve()
    })
    expect(mocks.restartBotTab).toHaveBeenCalledTimes(1)
  })

  it('sets a restart-failed notice on failure and clears it on the next attempt', async () => {
    mocks.restartBotTab.mockResolvedValueOnce({ status: 'failed', tab: null })
    mocks.state = baseState([tab], {})
    render(true)
    await act(async () => {
      sessions!.requestRestart('t1')
      await Promise.resolve()
    })
    expect(sessions!.launchNotice).toEqual({ kind: 'restart-failed' })

    mocks.restartBotTab.mockResolvedValueOnce({
      status: 'unavailable',
      tab: null,
      target: { kind: 'unavailable', reason: 'routing-unavailable', detail: 'cooldown' }
    })
    await act(async () => {
      sessions!.requestRestart('t1')
      await Promise.resolve()
    })
    expect(sessions!.launchNotice).toMatchObject({
      kind: 'unavailable',
      reason: 'routing-unavailable'
    })

    mocks.restartBotTab.mockResolvedValueOnce({ status: 'restarted', tab: null })
    await act(async () => {
      sessions!.requestRestart('t1')
      await Promise.resolve()
    })
    expect(sessions!.launchNotice).toBeNull()
  })
})
