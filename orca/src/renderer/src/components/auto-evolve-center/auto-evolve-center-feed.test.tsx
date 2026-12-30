// @vitest-environment happy-dom

import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  AutoEvolveAttentionTarget,
  AutoEvolveCenterFeedMessage
} from '../../../../shared/auto-evolve-center-types'
import {
  getAutoEvolveCenterFeedMessage,
  useAutoEvolveCenterFeedMessage,
  useAutoEvolveCenterFeedResident
} from './auto-evolve-center-feed'
import { useAutoEvolveCenter } from './use-auto-evolve-center'

const mocks = vi.hoisted(() => ({
  subscribeFeed: vi.fn(),
  refreshFeed: vi.fn<() => Promise<void>>(),
  request: vi.fn(),
  onNavigate: vi.fn(),
  openTaskPage: vi.fn(),
  storeState: {
    activeView: 'terminal' as const,
    previousViewBeforeTasks: 'terminal' as const,
    activeWorktreeId: 'wt-1',
    activeTabType: 'terminal' as const,
    activeTabId: 'tab-1',
    activeTabIdByWorktree: {},
    terminalLayoutsByTabId: {},
    worktreesByRepo: {},
    openTaskPage: (...args: unknown[]) => mocks.openTaskPage(...args)
  }
}))

vi.mock('@/store', () => ({
  useAppStore: Object.assign(
    (selector: (state: typeof mocks.storeState) => unknown) => selector(mocks.storeState),
    { getState: () => mocks.storeState }
  )
}))

vi.mock('sonner', () => ({
  toast: { error: vi.fn(), success: vi.fn() }
}))

let feedListener: ((message: AutoEvolveCenterFeedMessage) => void) | null = null
let navigateListener: ((target: AutoEvolveAttentionTarget) => void) | null = null
let preloadUnsubscribe: ReturnType<typeof vi.fn>
let version = 0

function emit(overrides: Partial<AutoEvolveCenterFeedMessage> = {}): void {
  version += 1
  feedListener?.({
    version,
    configVersion: 'cfg-1',
    status: 'ok',
    snapshot: { runs: [], items: [], policies: [] },
    fetchedAt: 1,
    error: null,
    stale: false,
    ...overrides
  })
}

function setCenterApi(available: boolean): void {
  Object.defineProperty(window, 'api', {
    value: {
      autoEvolveCenter: available
        ? {
            request: mocks.request,
            subscribeFeed: mocks.subscribeFeed,
            refreshFeed: mocks.refreshFeed,
            onNavigate: mocks.onNavigate
          }
        : undefined
    },
    writable: true,
    configurable: true
  })
}

beforeEach(() => {
  mocks.subscribeFeed.mockReset()
  mocks.refreshFeed.mockReset().mockResolvedValue(undefined)
  mocks.request.mockReset()
  mocks.onNavigate.mockReset()
  mocks.openTaskPage.mockReset()
  navigateListener = null
  mocks.onNavigate.mockImplementation((listener) => {
    navigateListener = listener
    return vi.fn()
  })
  feedListener = null
  version = 0
  preloadUnsubscribe = vi.fn()
  mocks.subscribeFeed.mockImplementation((listener) => {
    feedListener = listener
    return preloadUnsubscribe
  })
  setCenterApi(true)
})

afterEach(() => {
  cleanup()
  setCenterApi(false)
})

describe('auto-evolve-center feed store (#392)', () => {
  it('subscribes at the resident layer before any Tasks consumer mounts', () => {
    renderHook(() => useAutoEvolveCenterFeedResident())
    expect(mocks.subscribeFeed).toHaveBeenCalledTimes(1)

    act(() => emit())
    expect(getAutoEvolveCenterFeedMessage()?.status).toBe('ok')
  })

  it('keeps one subscription across consumer mount/unmount (page switches)', () => {
    const resident = renderHook(() => useAutoEvolveCenterFeedResident())
    const consumer = renderHook(() => useAutoEvolveCenter())
    expect(mocks.subscribeFeed).toHaveBeenCalledTimes(1)

    act(() => emit())
    expect(consumer.result.current.status).toBe('ready')

    // Leaving Tasks unmounts the consumer; the resident subscription — and
    // the shared message — must survive untouched.
    consumer.unmount()
    expect(mocks.subscribeFeed).toHaveBeenCalledTimes(1)
    expect(preloadUnsubscribe).not.toHaveBeenCalled()
    expect(getAutoEvolveCenterFeedMessage()?.status).toBe('ok')

    // Re-entering Tasks remounts the consumer against the same feed state.
    const again = renderHook(() => useAutoEvolveCenter())
    expect(again.result.current.status).toBe('ready')
    expect(again.result.current.snapshot).not.toBeNull()
    expect(mocks.subscribeFeed).toHaveBeenCalledTimes(1)

    resident.unmount()
    again.unmount()
  })

  it('releases the preload subscription only when the last subscriber leaves', () => {
    const consumer = renderHook(() => useAutoEvolveCenter())
    expect(mocks.subscribeFeed).toHaveBeenCalledTimes(1)
    consumer.unmount()
    // The consumer alone held the store open; its unmount releases.
    expect(preloadUnsubscribe).toHaveBeenCalledTimes(1)
    expect(getAutoEvolveCenterFeedMessage()).toBeNull()
  })

  it('drops non-increasing versions so shared state cannot regress', () => {
    renderHook(() => useAutoEvolveCenterFeedMessage())
    act(() => {
      emit({ version: 5, snapshot: { runs: [], items: [], policies: [] } })
      emit({ version: 4, status: 'error', error: 'late', snapshot: null })
    })
    const message = getAutoEvolveCenterFeedMessage()
    expect(message?.version).toBe(5)
    expect(message?.status).toBe('ok')
  })

  it('routes OS notification clicks to the Auto Evolve center from the resident hook (#692)', () => {
    renderHook(() => useAutoEvolveCenterFeedResident())
    expect(mocks.onNavigate).toHaveBeenCalledTimes(1)

    act(() => {
      navigateListener?.({ view: 'activity', decisionKey: undefined })
    })
    expect(mocks.openTaskPage).toHaveBeenCalledWith({
      autoEvolveNavigation: expect.objectContaining({
        view: 'activity',
        returnLocation: expect.objectContaining({ view: 'terminal' })
      })
    })

    act(() => {
      navigateListener?.({ view: 'decisions', decisionKey: 'dec-1' })
    })
    expect(mocks.openTaskPage).toHaveBeenLastCalledWith({
      autoEvolveNavigation: expect.objectContaining({
        view: 'decisions',
        decisionKey: 'dec-1'
      })
    })

    act(() => {
      navigateListener?.({
        view: 'activity',
        repo: 'id:repo-1',
        poolId: 'pool-a'
      })
    })
    expect(mocks.openTaskPage).toHaveBeenLastCalledWith({
      autoEvolveNavigation: expect.objectContaining({
        view: 'activity',
        activityStop: { repo: 'id:repo-1', poolId: 'pool-a' }
      })
    })
  })

  it('refreshes through the coalesced channel when the window becomes visible', () => {
    renderHook(() => useAutoEvolveCenterFeedResident())
    Object.defineProperty(document, 'visibilityState', {
      value: 'visible',
      configurable: true
    })
    document.dispatchEvent(new Event('visibilitychange'))
    expect(mocks.refreshFeed).toHaveBeenCalledTimes(1)
  })
})
