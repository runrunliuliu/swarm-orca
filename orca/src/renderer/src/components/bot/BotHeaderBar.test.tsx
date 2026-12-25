// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TerminalTab } from '../../../../shared/terminal-tab-types'
import type { BotTabLaunchInfo } from './bot-tab-launch-info'

const mocks = vi.hoisted(() => {
  const quota: { current: unknown } = { current: null }
  const launchInfo: { current: BotTabLaunchInfo | null } = { current: null }
  return {
    quota,
    launchInfo,
    state: {
      openQuotaRoutingPage: vi.fn(),
      openSettingsPage: vi.fn()
    }
  }
})

vi.mock('@/store', () => {
  const useAppStore = Object.assign(
    (selector: (state: typeof mocks.state) => unknown) => selector(mocks.state),
    { getState: () => mocks.state }
  )
  return { useAppStore }
})
vi.mock('@/hooks/useQuotaRoutingRecommendation', () => ({
  useQuotaRoutingRecommendation: () => mocks.quota.current,
  formatPoolHintTooltip: () => 'pool tooltip'
}))
vi.mock('./bot-tab-launch-info', () => ({
  useBotTabLaunchInfo: () => mocks.launchInfo.current
}))
vi.mock('@/lib/bot-workspace-directories', () => ({
  loadBotWorkspaceDirectories: () => Promise.resolve({ botHome: '', botCwd: '' }),
  resolveBotExecutionDirectory: () => undefined
}))

import { BotHeaderBar } from './BotHeaderBar'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

// oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the header bar reads only the fields set here.
const TAB = {
  id: 't1',
  title: 'claude',
  worktreeId: '__orca_bot__',
  startupCwd: '/home/me/.orca/bot',
  launchAgent: 'claude',
  createdAt: 1,
  sortOrder: 0
} as TerminalTab

function quotaWith(candidateId: string, agent = 'codex') {
  return {
    decision: {},
    topCandidate: {
      candidateId,
      agent,
      profile: 'default',
      poolId: `${agent}_pool`,
      eligible: true,
      skipReasons: [],
      breakdown: null,
      summary: 'summary'
    },
    topPool: null,
    byAgent: new Map()
  }
}

let root: Root | null = null
let container: HTMLDivElement | null = null

function render(props: Partial<Parameters<typeof BotHeaderBar>[0]> = {}): void {
  if (!container) {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  }
  act(() => {
    root!.render(
      <BotHeaderBar
        isActive
        tabs={[TAB]}
        activeTabId="t1"
        pendingRestartTabId={null}
        restartingTabId={null}
        onNewTab={vi.fn()}
        onRequestRestart={vi.fn()}
        onConfirmRestart={vi.fn()}
        onCancelRestart={vi.fn()}
        {...props}
      />
    )
  })
}

beforeEach(() => {
  mocks.quota.current = null
  mocks.launchInfo.current = null
  mocks.state.openQuotaRoutingPage.mockClear()
  mocks.state.openSettingsPage.mockClear()
})

afterEach(() => {
  act(() => root?.unmount())
  root = null
  container?.remove()
  container = null
  Reflect.deleteProperty(window, 'api')
})

describe('BotHeaderBar', () => {
  it('shows agent, model, pool and cwd for the active tab', () => {
    mocks.launchInfo.current = {
      agent: 'codex',
      model: 'gpt-5.3-codex',
      tier: 'heavy',
      poolId: 'codex_pool',
      candidateId: 'codex:deep',
      candidate: null,
      pool: null,
      degradedReason: null
    }
    mocks.quota.current = quotaWith('codex:deep')
    render()
    const bar = container!.querySelector('[data-bot-header-bar]')!
    expect(bar.textContent).toContain('codex')
    expect(bar.textContent).toContain('gpt-5.3-codex')
    expect(bar.textContent).toContain('codex_pool')
    expect(bar.textContent).toContain('/home/me/.orca/bot')
    // Same candidateId as the live recommendation: no update pill.
    expect(bar.textContent).not.toContain('Updated:')
  })

  it('shows a lightweight pill when the heavy recommendation changed, without restarting anything', () => {
    mocks.launchInfo.current = {
      agent: 'claude',
      model: null,
      tier: 'default',
      poolId: null,
      candidateId: null,
      candidate: null,
      pool: null,
      degradedReason: null
    }
    mocks.quota.current = quotaWith('codex:deep', 'codex')
    const onNewTab = vi.fn()
    const onRequestRestart = vi.fn()
    const onConfirmRestart = vi.fn()
    render({ onNewTab, onRequestRestart, onConfirmRestart })

    const bar = container!.querySelector('[data-bot-header-bar]')!
    expect(bar.textContent).toContain('Updated:')
    // The pill is advisory only: nothing was stopped or relaunched by rendering it.
    expect(onConfirmRestart).not.toHaveBeenCalled()

    const restartButton = Array.from(bar.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('restart')
    )!
    act(() => {
      restartButton.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    expect(onRequestRestart).toHaveBeenCalledWith('t1')
    expect(onConfirmRestart).not.toHaveBeenCalled()

    const newTabButton = Array.from(bar.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('new tab')
    )!
    act(() => {
      newTabButton.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    expect(onNewTab).toHaveBeenCalledTimes(1)
  })

  it('requires confirmation before restarting a running session', () => {
    const onConfirmRestart = vi.fn()
    const onCancelRestart = vi.fn()
    render({ pendingRestartTabId: 't1', onConfirmRestart, onCancelRestart })

    const dialog = container!.querySelector('[role="alertdialog"]')
    expect(dialog).not.toBeNull()

    const cancel = Array.from(dialog!.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('Cancel')
    )!
    act(() => {
      cancel.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    expect(onCancelRestart).toHaveBeenCalled()
    expect(onConfirmRestart).not.toHaveBeenCalled()

    render({ pendingRestartTabId: 't1', onConfirmRestart, onCancelRestart })
    const confirm = Array.from(
      container!.querySelector('[role="alertdialog"]')!.querySelectorAll('button')
    ).find((button) => button.textContent?.includes('Restart'))!
    act(() => {
      confirm.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    expect(onConfirmRestart).toHaveBeenCalledWith('t1')
  })

  it('does not show the update pill for a tab without launch metadata', () => {
    mocks.launchInfo.current = null
    mocks.quota.current = quotaWith('codex:deep', 'codex')
    render()
    const bar = container!.querySelector('[data-bot-header-bar]')!
    expect(bar.textContent).not.toContain('Updated:')
  })

  it('disables the pill restart action while a restart is in flight', () => {
    mocks.launchInfo.current = {
      agent: 'claude',
      model: null,
      tier: 'default',
      poolId: null,
      candidateId: null,
      candidate: null,
      pool: null,
      degradedReason: null
    }
    mocks.quota.current = quotaWith('codex:deep', 'codex')
    render({ restartingTabId: 't1' })

    const bar = container!.querySelector('[data-bot-header-bar]')!
    const restartButton = Array.from(bar.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('restart')
    )!
    expect(restartButton.disabled).toBe(true)
  })

  it('keeps the Quota Routing entry visible when routing is configured but no candidate is live', async () => {
    Reflect.set(window, 'api', {
      quotaRouting: {
        getStatus: vi.fn(async () => ({ configLoaded: true, configError: null }))
      }
    })
    mocks.quota.current = null
    render()
    await act(async () => {
      await Promise.resolve()
    })
    const button = container!.querySelector('button[aria-label="Open Quota Routing"]')
    expect(button).not.toBeNull()
  })
})
