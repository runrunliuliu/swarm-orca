// @vitest-environment happy-dom

import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ArchivedSessionRelease } from './resource-usage-archived-sessions'

const mocks = vi.hoisted(() => ({
  runSleepWorktrees: vi.fn(async (_worktreeIds: readonly string[]) => {})
}))

vi.mock('../sidebar/sleep-worktree-flow', () => ({
  runSleepWorktrees: mocks.runSleepWorktrees
}))

import { useArchivedSessionRelease } from './use-archived-session-release'

const REQUEST: ArchivedSessionRelease = {
  worktreeIds: ['repo::/delivered-a', 'repo::/delivered-b'],
  sessionCount: 3,
  memory: 443_900_000
}

function renderRelease(refreshSessions: () => Promise<void> = async () => {}) {
  return renderHook(() => useArchivedSessionRelease({ refreshSessions }))
}

beforeEach(() => {
  mocks.runSleepWorktrees.mockClear()
})
afterEach(cleanup)

describe('archived session release', () => {
  it('stops nothing until the confirmation is accepted', async () => {
    const { result } = renderRelease()

    act(() => result.current.requestRelease(REQUEST))

    expect(result.current.releaseConfirm).toEqual(REQUEST)
    expect(mocks.runSleepWorktrees).not.toHaveBeenCalled()
  })

  it('sleeps exactly the confirmed workspaces, closes the dialog and refreshes inventory', async () => {
    const refreshSessions = vi.fn(async () => {})
    const { result } = renderRelease(refreshSessions)

    act(() => result.current.requestRelease(REQUEST))
    await act(async () => {
      await result.current.runReleaseConfirmed()
    })

    // Why the shared sleep flow: it releases the PTY processes and keeps tabs/layouts, unlike
    // `terminal close --worktree --all`, which deletes those records for good.
    expect(mocks.runSleepWorktrees).toHaveBeenCalledTimes(1)
    expect(mocks.runSleepWorktrees).toHaveBeenCalledWith(REQUEST.worktreeIds)
    expect(result.current.releaseConfirm).toBeNull()
    expect(result.current.releasing).toBe(false)
    expect(refreshSessions).toHaveBeenCalledTimes(1)
  })

  it('does nothing when nothing was requested', async () => {
    const { result } = renderRelease()

    await act(async () => {
      await result.current.runReleaseConfirmed()
    })

    expect(mocks.runSleepWorktrees).not.toHaveBeenCalled()
  })

  it('closes the dialog and refreshes even when the sleep flow rejects', async () => {
    const refreshSessions = vi.fn(async () => {})
    mocks.runSleepWorktrees.mockRejectedValueOnce(new Error('store unavailable'))
    const { result } = renderRelease(refreshSessions)

    act(() => result.current.requestRelease(REQUEST))
    await act(async () => {
      await expect(result.current.runReleaseConfirmed()).rejects.toThrow('store unavailable')
    })

    // Why: a stuck dialog would leave the panel unusable, and the inventory must still be re-read
    // so a partial sleep is visible instead of frozen.
    expect(result.current.releaseConfirm).toBeNull()
    expect(result.current.releasing).toBe(false)
    expect(refreshSessions).toHaveBeenCalledTimes(1)
  })
})
