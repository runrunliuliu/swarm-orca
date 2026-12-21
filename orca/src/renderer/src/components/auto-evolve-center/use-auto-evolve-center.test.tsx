// @vitest-environment happy-dom

import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  AutoEvolveCenterRequest,
  AutoEvolveCenterResult,
  AutoEvolveCenterSnapshot
} from '../../../../shared/auto-evolve-center-types'
import { useAutoEvolveCenter } from './use-auto-evolve-center'

const mocks = vi.hoisted(() => ({
  request: vi.fn<(request: AutoEvolveCenterRequest) => Promise<AutoEvolveCenterResult>>(),
  toastError: vi.fn(),
  toastSuccess: vi.fn()
}))

vi.mock('sonner', () => ({
  toast: { error: mocks.toastError, success: mocks.toastSuccess }
}))

const EMPTY_SNAPSHOT: AutoEvolveCenterSnapshot = { runs: [], items: [], policies: [] }

function okResult(snapshot: AutoEvolveCenterSnapshot = EMPTY_SNAPSHOT): AutoEvolveCenterResult {
  return { status: 'ok', snapshot }
}

function setCenterApi(request: typeof mocks.request | undefined): void {
  Object.defineProperty(window, 'api', {
    value: { autoEvolveCenter: request === undefined ? undefined : { request } },
    writable: true,
    configurable: true
  })
}

beforeEach(() => {
  mocks.request.mockReset()
  mocks.toastError.mockReset()
  mocks.toastSuccess.mockReset()
  mocks.request.mockResolvedValue(okResult())
  setCenterApi(mocks.request)
})

afterEach(() => {
  cleanup()
  setCenterApi(undefined)
})

describe('useAutoEvolveCenter', () => {
  it('loads the snapshot and reports ready', async () => {
    const snapshot: AutoEvolveCenterSnapshot = {
      ...EMPTY_SNAPSHOT,
      runs: [{ repo: 'repo-a', startsUsed: 1, maxStarts: 4, deadlineAt: Date.now() + 1000, paused: false }]
    }
    mocks.request.mockResolvedValue(okResult(snapshot))
    const { result } = renderHook(() => useAutoEvolveCenter())
    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current.available).toBe(true)
    expect(result.current.snapshot?.runs).toHaveLength(1)
    expect(mocks.request).toHaveBeenCalledWith({ action: 'snapshot' })
  })

  it('reports unconfigured when the preload bridge is absent', async () => {
    setCenterApi(undefined)
    const { result } = renderHook(() => useAutoEvolveCenter())
    await waitFor(() => expect(result.current.status).toBe('unconfigured'))
    expect(result.current.available).toBe(false)
    expect(mocks.request).not.toHaveBeenCalled()
  })

  it('reports unconfigured when the backend answers unconfigured', async () => {
    mocks.request.mockResolvedValue({ status: 'unconfigured' })
    const { result } = renderHook(() => useAutoEvolveCenter())
    await waitFor(() => expect(result.current.status).toBe('unconfigured'))
    expect(result.current.snapshot).toBeNull()
  })

  it('sends the whitelisted decide payload and applies the returned snapshot', async () => {
    const { result } = renderHook(() => useAutoEvolveCenter())
    await waitFor(() => expect(result.current.status).toBe('ready'))

    const next = okResult({
      runs: [],
      items: [],
      policies: [
        {
          id: 'p1',
          version: 1,
          at: 1,
          ids: ['i1'],
          key: 'k',
          question: 'q',
          scope: 'project',
          choice: 'safe',
          grants: [],
          projects: ['repo-a'],
          expiresAt: Date.now() + 1000,
          revoked: false
        }
      ]
    })
    mocks.request.mockResolvedValueOnce(next)

    let outcome: Awaited<ReturnType<typeof result.current.decide>> = null
    await act(async () => {
      outcome = await result.current.decide(['i2', 'i1'], 'safe', 'project')
    })
    expect(outcome).toEqual({ outcomes: {}, applied: [], reported: false })
    const decideCall = mocks.request.mock.calls
      .map((call) => call[0])
      .find((request) => request.action === 'decide')
    expect(decideCall).toEqual({
      action: 'decide',
      ids: ['i2', 'i1'],
      choice: 'safe',
      scope: 'project',
      confirmed: true
    })
    expect(result.current.snapshot?.policies).toHaveLength(1)
  })

  it('drops a duplicate decide while the same id set is in flight', async () => {
    const { result } = renderHook(() => useAutoEvolveCenter())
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
      release?.(okResult())
      await Promise.all([first, second])
    })
    const decideCalls = mocks.request.mock.calls.filter(
      (call) => call[0].action === 'decide'
    )
    expect(decideCalls).toHaveLength(1)
    await expect(second).resolves.toBeNull()
    await expect(first).resolves.toEqual({ outcomes: {}, applied: [], reported: false })
  })

  it('returns the per-item decide receipt when the backend reports one', async () => {
    const { result } = renderHook(() => useAutoEvolveCenter())
    await waitFor(() => expect(result.current.status).toBe('ready'))

    mocks.request.mockResolvedValueOnce(
      okResult({
        ...EMPTY_SNAPSHOT,
        decisionResult: {
          ids: ['i1', 'i2'],
          choice: 'a',
          scope: 'once',
          applied: ['i1'],
          outcomes: { i1: 'applied', i2: 'recheck_failed' }
        }
      })
    )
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
      release?.(okResult())
      await Promise.all([accept, reject])
    })
    const reviewCalls = mocks.request.mock.calls.filter(
      (call) => call[0].action === 'review'
    )
    expect(reviewCalls).toHaveLength(1)
    expect(reviewCalls[0][0]).toEqual({ action: 'review', id: 'r1', verdict: 'accepted' })
    await expect(reject).resolves.toBe(false)
    // Only the accepted verdict toasts; the dropped duplicate submits nothing.
    expect(mocks.toastSuccess).toHaveBeenCalledTimes(1)
  })

  it('sends pause and revoke payloads', async () => {
    const { result } = renderHook(() => useAutoEvolveCenter())
    await waitFor(() => expect(result.current.status).toBe('ready'))

    await act(async () => {
      await result.current.pause()
      await result.current.revoke('pol-9')
    })
    const actions = mocks.request.mock.calls.map((call) => call[0].action)
    expect(actions).toContain('pause')
    expect(actions).toContain('revoke')
    expect(mocks.request).toHaveBeenCalledWith({ action: 'revoke', id: 'pol-9' })
  })

  it('re-reads the snapshot after a failed mutation', async () => {
    const { result } = renderHook(() => useAutoEvolveCenter())
    await waitFor(() => expect(result.current.status).toBe('ready'))
    const callsBefore = mocks.request.mock.calls.length

    mocks.request.mockRejectedValueOnce(new Error('boom'))
    let ok = true
    await act(async () => {
      ok = await result.current.revoke('pol-1')
    })
    expect(ok).toBe(false)
    expect(mocks.toastError).toHaveBeenCalled()
    // Initial snapshot + failed revoke + recovery snapshot.
    expect(mocks.request.mock.calls.length).toBe(callsBefore + 2)
    expect(result.current.status).toBe('ready')
  })

  it('treats an unconfigured action result as failure and toasts', async () => {
    const { result } = renderHook(() => useAutoEvolveCenter())
    await waitFor(() => expect(result.current.status).toBe('ready'))

    mocks.request.mockResolvedValueOnce({ status: 'unconfigured' })
    let ok = true
    await act(async () => {
      ok = await result.current.pause()
    })
    expect(ok).toBe(false)
    expect(mocks.toastError).toHaveBeenCalled()
  })
})
