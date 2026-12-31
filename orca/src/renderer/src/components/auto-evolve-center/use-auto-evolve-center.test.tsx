// @vitest-environment happy-dom

import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  AutoEvolveCenterFeedMessage,
  AutoEvolveCenterRequest,
  AutoEvolveCenterResult,
  AutoEvolveCenterSnapshot
} from '../../../../shared/auto-evolve-center-types'
import { useAutoEvolveCenter } from './use-auto-evolve-center'
import { useAutoEvolveCenterFeedResident } from './auto-evolve-center-feed'

const mocks = vi.hoisted(() => ({
  request:
    vi.fn<
      (
        request: AutoEvolveCenterRequest,
        diagnostics?: { requestId: string; trigger: string }
      ) => Promise<AutoEvolveCenterResult>
    >(),
  subscribeFeed: vi.fn(),
  refreshFeed: vi.fn<(diagnostics?: unknown) => Promise<void>>(),
  toastError: vi.fn(),
  toastSuccess: vi.fn()
}))

vi.mock('sonner', () => ({
  toast: { error: mocks.toastError, success: mocks.toastSuccess }
}))

const EMPTY_SNAPSHOT: AutoEvolveCenterSnapshot = { runs: [], items: [], policies: [] }

let feedListener: ((message: AutoEvolveCenterFeedMessage) => void) | null = null
let feedVersion = 0

function feedMessage(
  overrides: Partial<AutoEvolveCenterFeedMessage> = {}
): AutoEvolveCenterFeedMessage {
  feedVersion += 1
  return {
    version: feedVersion,
    configVersion: 'cfg-1',
    status: 'ok',
    snapshot: EMPTY_SNAPSHOT,
    fetchedAt: 1_700_000_000_000,
    error: null,
    stale: false,
    ...overrides
  }
}

function emit(message: AutoEvolveCenterFeedMessage): void {
  feedListener?.(message)
}

function emitOk(snapshot: AutoEvolveCenterSnapshot = EMPTY_SNAPSHOT): void {
  emit(feedMessage({ snapshot }))
}

function setCenterApi(available: boolean): void {
  Object.defineProperty(window, 'api', {
    value: {
      autoEvolveCenter: available
        ? {
            request: mocks.request,
            subscribeFeed: mocks.subscribeFeed,
            refreshFeed: mocks.refreshFeed
          }
        : undefined
    },
    writable: true,
    configurable: true
  })
}

beforeEach(() => {
  mocks.request.mockReset()
  mocks.subscribeFeed.mockReset()
  mocks.refreshFeed.mockReset()
  mocks.toastError.mockReset()
  mocks.toastSuccess.mockReset()
  feedListener = null
  feedVersion = 0
  mocks.request.mockResolvedValue({ status: 'ok', snapshot: EMPTY_SNAPSHOT })
  mocks.refreshFeed.mockResolvedValue(undefined)
  mocks.subscribeFeed.mockImplementation((listener) => {
    feedListener = listener
    return vi.fn()
  })
  setCenterApi(true)
})

afterEach(() => {
  cleanup()
  setCenterApi(false)
})

describe('useAutoEvolveCenter', () => {
  it('subscribes to the resident feed and reports ready on the first ok push', async () => {
    const snapshot: AutoEvolveCenterSnapshot = {
      ...EMPTY_SNAPSHOT,
      runs: [
        {
          repo: 'repo-a',
          startsUsed: 1,
          maxStarts: 4,
          deadlineAt: Date.now() + 1000,
          paused: false
        }
      ]
    }
    const { result } = renderHook(() => useAutoEvolveCenter())
    expect(mocks.subscribeFeed).toHaveBeenCalledTimes(1)

    await act(async () => {
      emitOk(snapshot)
    })
    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current.available).toBe(true)
    expect(result.current.snapshot?.runs).toHaveLength(1)
    expect(result.current.stale).toBe(false)
    expect(result.current.fetchedAt).toBe(1_700_000_000_000)
  })

  it('reports unconfigured when the preload bridge is absent', async () => {
    setCenterApi(false)
    const { result } = renderHook(() => useAutoEvolveCenter())
    await waitFor(() => expect(result.current.status).toBe('unconfigured'))
    expect(result.current.available).toBe(false)
    expect(mocks.subscribeFeed).not.toHaveBeenCalled()
  })

  it('reports unconfigured when the feed pushes unconfigured', async () => {
    const { result } = renderHook(() => useAutoEvolveCenter())
    await act(async () => {
      emit(feedMessage({ status: 'unconfigured', snapshot: null, fetchedAt: null }))
    })
    await waitFor(() => expect(result.current.status).toBe('unconfigured'))
    expect(result.current.snapshot).toBeNull()
    expect(result.current.available).toBe(false)
  })

  it('drops pushes that are not newer than the last applied version', async () => {
    const { result } = renderHook(() => useAutoEvolveCenter())
    const v1 = feedMessage({ version: 10, snapshot: EMPTY_SNAPSHOT })
    const v2 = feedMessage({
      version: 11,
      snapshot: {
        ...EMPTY_SNAPSHOT,
        runs: [{ repo: 'new', startsUsed: 1, maxStarts: 1, deadlineAt: 9, paused: false }]
      }
    })
    const stale = feedMessage({ version: 9, snapshot: null, status: 'error', error: 'late' })
    await act(async () => {
      emit(v1)
      emit(v2)
      emit(stale)
    })
    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current.error).toBeNull()
    expect(result.current.snapshot).toEqual(v2.snapshot)
  })

  it('clears old data when the feed switches config version', async () => {
    const { result } = renderHook(() => useAutoEvolveCenter())
    await act(async () => {
      emitOk({
        ...EMPTY_SNAPSHOT,
        runs: [{ repo: 'old', startsUsed: 1, maxStarts: 1, deadlineAt: 9, paused: false }]
      })
    })
    await waitFor(() => expect(result.current.snapshot?.runs[0]?.repo).toBe('old'))

    await act(async () => {
      emit(
        feedMessage({ configVersion: 'cfg-2', status: 'loading', snapshot: null, fetchedAt: null })
      )
    })
    expect(result.current.snapshot).toBeNull()
    expect(result.current.status).toBe('loading')

    await act(async () => {
      emit(feedMessage({ configVersion: 'cfg-2', snapshot: EMPTY_SNAPSHOT }))
    })
    expect(result.current.status).toBe('ready')
  })

  it('marks a failed refresh stale and refuses to submit against it', async () => {
    const { result } = renderHook(() => useAutoEvolveCenter())
    await act(async () => {
      emitOk()
    })
    await waitFor(() => expect(result.current.status).toBe('ready'))

    await act(async () => {
      emit(
        feedMessage({
          status: 'error',
          error: 'center down',
          stale: true,
          snapshot: EMPTY_SNAPSHOT
        })
      )
    })
    expect(result.current.stale).toBe(true)
    expect(result.current.status).toBe('error')

    const callsBefore = mocks.request.mock.calls.length
    let outcome: Awaited<ReturnType<typeof result.current.decide>> = {
      outcomes: {},
      applied: [],
      reported: false
    }
    await act(async () => {
      outcome = await result.current.decide(['i1'], 'safe', 'once')
    })
    expect(outcome).toBeNull()
    expect(mocks.request.mock.calls.length).toBe(callsBefore)
    expect(mocks.toastError).toHaveBeenCalled()
  })

  it('refreshes through the feed on demand and on visibility return', async () => {
    // The visibility listener lives on the resident subscription (#392), so
    // the test mounts it alongside the consumer like the app shell does.
    const { result } = renderHook(() => {
      useAutoEvolveCenterFeedResident()
      return useAutoEvolveCenter()
    })
    await act(async () => {
      await result.current.refresh()
    })
    expect(mocks.refreshFeed).toHaveBeenCalledTimes(1)

    Object.defineProperty(document, 'visibilityState', {
      value: 'visible',
      configurable: true
    })
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    expect(mocks.refreshFeed).toHaveBeenCalledTimes(2)
  })

  it('sends the whitelisted decide payload and reports success', async () => {
    const { result } = renderHook(() => useAutoEvolveCenter())
    await act(async () => {
      emitOk()
    })
    await waitFor(() => expect(result.current.status).toBe('ready'))

    mocks.request.mockResolvedValueOnce({ status: 'ok', snapshot: EMPTY_SNAPSHOT })
    let outcome: Awaited<ReturnType<typeof result.current.decide>> = null
    await act(async () => {
      outcome = await result.current.decide(['i2', 'i1'], 'safe', 'project')
    })
    expect(outcome).toEqual({ outcomes: {}, applied: [], reported: false })
    expect(mocks.request).toHaveBeenCalledWith(
      {
        action: 'decide',
        ids: ['i2', 'i1'],
        choice: 'safe',
        scope: 'project',
        confirmed: true
      },
      expect.objectContaining({ trigger: 'page-action' })
    )
  })

  it('passes the merge-train action through IPC with its fences', async () => {
    const { result } = renderHook(() => useAutoEvolveCenter())
    await act(async () => {
      emitOk()
    })
    await waitFor(() => expect(result.current.status).toBe('ready'))

    mocks.request.mockResolvedValueOnce({ status: 'ok', snapshot: EMPTY_SNAPSHOT })
    let ok = false
    await act(async () => {
      ok = await result.current.mergeTrain!('remove', {
        repo: 'id:repo-test',
        targetBranch: 'main',
        generation: 3,
        taskKey: 'a'.repeat(64),
        requestKey: 'rk-1'
      })
    })
    expect(ok).toBe(true)
    expect(mocks.request).toHaveBeenCalledWith(
      {
        action: 'merge-train',
        op: 'remove',
        repo: 'id:repo-test',
        targetBranch: 'main',
        confirmed: true,
        generation: 3,
        taskKey: 'a'.repeat(64),
        requestKey: 'rk-1'
      },
      expect.objectContaining({ trigger: 'page-action' })
    )
  })

  it('drops a duplicate decide while the same id set is in flight', async () => {
    const { result } = renderHook(() => useAutoEvolveCenter())
    await act(async () => {
      emitOk()
    })
    await waitFor(() => expect(result.current.status).toBe('ready'))

    let release: ((value: AutoEvolveCenterResult) => void) | undefined
    mocks.request.mockImplementationOnce(
      () => new Promise<AutoEvolveCenterResult>((resolve) => (release = resolve))
    )
    let first: Promise<unknown> | undefined
    let second: Promise<unknown> | undefined
    await act(async () => {
      first = result.current.decide(['i1'], 'safe', 'once')
      second = result.current.decide(['i1'], 'fast', 'once')
    })
    await act(async () => {
      release?.({ status: 'ok', snapshot: EMPTY_SNAPSHOT })
      await Promise.all([first, second])
    })
    const decideCalls = mocks.request.mock.calls.filter((call) => call[0].action === 'decide')
    expect(decideCalls).toHaveLength(1)
    await expect(second).resolves.toBeNull()
    await expect(first).resolves.toEqual({ outcomes: {}, applied: [], reported: false })
  })

  it('returns the per-item decide receipt when the backend reports one', async () => {
    const { result } = renderHook(() => useAutoEvolveCenter())
    await act(async () => {
      emitOk()
    })
    await waitFor(() => expect(result.current.status).toBe('ready'))

    mocks.request.mockResolvedValueOnce({
      status: 'ok',
      snapshot: {
        ...EMPTY_SNAPSHOT,
        decisionResult: {
          ids: ['i1', 'i2'],
          choice: 'a',
          scope: 'once',
          applied: ['i1'],
          outcomes: { i1: 'applied', i2: 'recheck_failed' }
        }
      }
    })
    let outcome: Awaited<ReturnType<typeof result.current.decide>> = null
    await act(async () => {
      outcome = await result.current.decide(['i1', 'i2'], 'a', 'once')
    })
    expect(outcome).toEqual({
      outcomes: { i1: 'applied', i2: 'recheck_failed' },
      applied: ['i1'],
      reported: true
    })
  })

  it('shares one pending key across accept and reject on the same review', async () => {
    const { result } = renderHook(() => useAutoEvolveCenter())
    await act(async () => {
      emitOk()
    })
    await waitFor(() => expect(result.current.status).toBe('ready'))

    let release: ((value: AutoEvolveCenterResult) => void) | undefined
    mocks.request.mockImplementationOnce(
      () => new Promise<AutoEvolveCenterResult>((resolve) => (release = resolve))
    )
    let accept: Promise<boolean> | undefined
    let reject: Promise<boolean> | undefined
    await act(async () => {
      accept = result.current.review('r1', 'accepted')
      reject = result.current.review('r1', 'rejected')
    })
    await act(async () => {
      release?.({ status: 'ok', snapshot: EMPTY_SNAPSHOT })
      await Promise.all([accept, reject])
    })
    const reviewCalls = mocks.request.mock.calls.filter((call) => call[0].action === 'review')
    expect(reviewCalls).toHaveLength(1)
    expect(reviewCalls[0][0]).toEqual({ action: 'review', id: 'r1', verdict: 'accepted' })
    await expect(reject).resolves.toBe(false)
    // Only the accepted verdict toasts; the dropped duplicate submits nothing.
    expect(mocks.toastSuccess).toHaveBeenCalledTimes(1)
  })

  it('sends the resume-global payload with confirmed and the stop target', async () => {
    const { result } = renderHook(() => useAutoEvolveCenter())
    await act(async () => {
      emitOk()
    })
    await waitFor(() => expect(result.current.status).toBe('ready'))

    await act(async () => {
      await result.current.resumeGlobal('id:repo-1', '', 'Hold cleared')
      await result.current.resumeGlobal('id:repo-1', 'operator', 'Hold cleared')
    })
    expect(mocks.request).toHaveBeenCalledWith(
      {
        action: 'resume-global',
        repo: 'id:repo-1',
        target: '',
        reason: 'Hold cleared',
        confirmed: true
      },
      expect.objectContaining({ trigger: 'page-action' })
    )
    expect(mocks.request).toHaveBeenCalledWith(
      {
        action: 'resume-global',
        repo: 'id:repo-1',
        target: 'operator',
        reason: 'Hold cleared',
        confirmed: true
      },
      expect.objectContaining({ trigger: 'page-action' })
    )
  })

  it('sends the authorize-retry payload bound to the displayed attempt', async () => {
    const { result } = renderHook(() => useAutoEvolveCenter())
    await act(async () => {
      emitOk()
    })
    await waitFor(() => expect(result.current.status).toBe('ready'))

    let ok = false
    await act(async () => {
      ok = await result.current.authorizeRetry(
        'id:repo-1',
        'task-9',
        'attempt-7',
        'reviewed the failure'
      )
    })
    expect(ok).toBe(true)
    expect(mocks.request).toHaveBeenCalledWith(
      {
        action: 'authorize-retry',
        repo: 'id:repo-1',
        taskKey: 'task-9',
        attemptId: 'attempt-7',
        reason: 'reviewed the failure',
        confirmed: true
      },
      expect.objectContaining({ trigger: 'page-action' })
    )
  })

  it('sends pause and revoke payloads', async () => {
    const { result } = renderHook(() => useAutoEvolveCenter())
    await act(async () => {
      emitOk()
    })
    await waitFor(() => expect(result.current.status).toBe('ready'))

    await act(async () => {
      await result.current.pause()
      await result.current.revoke('pol-9')
    })
    const actions = mocks.request.mock.calls.map((call) => call[0].action)
    expect(actions).toContain('pause')
    expect(actions).toContain('revoke')
    expect(mocks.request).toHaveBeenCalledWith(
      { action: 'revoke', id: 'pol-9' },
      expect.objectContaining({ trigger: 'page-action' })
    )
  })

  it('re-reads through the feed after a failed mutation', async () => {
    const { result } = renderHook(() => useAutoEvolveCenter())
    await act(async () => {
      emitOk()
    })
    await waitFor(() => expect(result.current.status).toBe('ready'))

    mocks.request.mockRejectedValueOnce(new Error('boom'))
    let ok = true
    await act(async () => {
      ok = await result.current.revoke('pol-1')
    })
    expect(ok).toBe(false)
    expect(mocks.toastError).toHaveBeenCalled()
    expect(mocks.refreshFeed).toHaveBeenCalled()
  })

  it('treats an unconfigured action result as failure and toasts', async () => {
    const { result } = renderHook(() => useAutoEvolveCenter())
    await act(async () => {
      emitOk()
    })
    await waitFor(() => expect(result.current.status).toBe('ready'))

    mocks.request.mockResolvedValueOnce({ status: 'unconfigured' })
    let ok = true
    await act(async () => {
      ok = await result.current.pause()
    })
    expect(ok).toBe(false)
    expect(mocks.toastError).toHaveBeenCalled()
  })

  it('sends the goals-proposal-evaluate payload for a manual re-evaluation', async () => {
    const { result } = renderHook(() => useAutoEvolveCenter())
    await act(async () => {
      emitOk()
    })
    await waitFor(() => expect(result.current.status).toBe('ready'))

    let ok = false
    await act(async () => {
      ok = (await result.current.evaluateGoals?.('id:repo-1')) === true
    })
    expect(ok).toBe(true)
    expect(mocks.request).toHaveBeenCalledWith(
      { action: 'goals-proposal-evaluate', repo: 'id:repo-1' },
      expect.objectContaining({ trigger: 'page-action' })
    )
  })

  it('triggers a non-blocking re-evaluation after a direction save', async () => {
    const { result } = renderHook(() => useAutoEvolveCenter())
    await act(async () => {
      emitOk()
    })
    await waitFor(() => expect(result.current.status).toBe('ready'))

    await act(async () => {
      await result.current.saveGoalDirection?.('id:repo-1', ['README.md'], 'north star')
    })
    // The re-evaluation spawn is intentionally not awaited by the save.
    await vi.waitFor(() => {
      const actions = mocks.request.mock.calls.map((call) => call[0].action)
      expect(actions).toEqual(['goals-direction-save', 'goals-proposal-evaluate'])
    })
    expect(mocks.request).toHaveBeenLastCalledWith(
      { action: 'goals-proposal-evaluate', repo: 'id:repo-1' },
      expect.objectContaining({ trigger: 'page-action' })
    )
  })

  it('does not re-evaluate when the direction save fails', async () => {
    const { result } = renderHook(() => useAutoEvolveCenter())
    await act(async () => {
      emitOk()
    })
    await waitFor(() => expect(result.current.status).toBe('ready'))

    mocks.request.mockRejectedValueOnce(new Error('boom'))
    let ok = true
    await act(async () => {
      ok = (await result.current.saveGoalDirection?.('id:repo-1', [], 'x')) === true
    })
    expect(ok).toBe(false)
    expect(mocks.request).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: 'goals-proposal-evaluate' }),
      expect.anything()
    )
  })

  it('requires a fresh successful push from the same runtime for navigation', async () => {
    const { result } = renderHook(() => useAutoEvolveCenter())
    act(() => emitOk())
    expect(await result.current.refresh()).toBe(false)
    for (const [message, expected] of [
      [feedMessage({ status: 'error', stale: true }), false],
      [feedMessage(), true],
      [feedMessage({ configVersion: 'cfg-2' }), false]
    ] as const) {
      mocks.refreshFeed.mockImplementationOnce(async () => emit(message))
      await act(async () => {
        expect(await result.current.refresh()).toBe(expected)
      })
    }
  })
})
