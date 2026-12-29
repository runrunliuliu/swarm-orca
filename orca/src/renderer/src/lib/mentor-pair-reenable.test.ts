import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const {
  mockCallRuntimeRpc,
  mockLaunchAgentInNewTab,
  mockReportAgentPromptDeliveryFailure,
  store
} = vi.hoisted(() => {
  const storeState: {
    tabsByWorktree: Record<string, { id: string; ptyId?: string | null; launchAgent?: string }[]>
    unifiedTabsByWorktree: Record<string, { id: string; entityId?: string; groupId: string }[]>
    activeGroupIdByWorktree: Record<string, string>
    createEmptySplitGroup: ReturnType<typeof vi.fn>
  } = {
    tabsByWorktree: {},
    unifiedTabsByWorktree: {},
    activeGroupIdByWorktree: {},
    createEmptySplitGroup: vi.fn()
  }
  return {
    mockCallRuntimeRpc: vi.fn(),
    mockLaunchAgentInNewTab: vi.fn(),
    mockReportAgentPromptDeliveryFailure: vi.fn(),
    store: storeState
  }
})

vi.mock('@/store', () => ({
  useAppStore: { getState: () => store }
}))

vi.mock('@/runtime/runtime-rpc-client', () => ({
  callRuntimeRpc: mockCallRuntimeRpc
}))

vi.mock('@/lib/worktree-runtime-owner', () => ({
  getRuntimeEnvironmentIdForWorktree: () => null
}))

vi.mock('@/lib/launch-agent-in-new-tab', () => ({
  launchAgentInNewTab: mockLaunchAgentInNewTab
}))

vi.mock('@/lib/agent-prompt-delivery-failure', () => ({
  reportAgentPromptDeliveryFailure: mockReportAgentPromptDeliveryFailure
}))

import { retryMentoredPairLaunch } from './mentor-pair-launch'
import { reenableMentoredMentor } from './mentor-pair-reenable'
import { readSavedMentoredPairs } from './mentor-pair-persistence'
import {
  activeMentoredPairMentorHandle,
  getMentoredPair,
  upsertMentoredPair,
  _resetMentoredPairsForTest,
  type MentoredPairRecord
} from './mentor-pair-state'

const WORKTREE_ID = 'repo::/test/wt'
const track = vi.fn()
const LAUNCH_NOTE_MARKER = 'UNIQUE-LAUNCH-NOTE-693-review-plan-A'

function releasedRetryContext() {
  return {
    objective: 'Mentored pair: mentored-ws',
    workerAgent: 'pi' as const,
    primaryTabId: 'worker-tab',
    backendSpawned: false,
    issueUrl: 'https://github.com/acme/web-app/issues/123',
    repoPath: '/repo',
    baseRef: null,
    note: `首次启动时先审查方案 A ${LAUNCH_NOTE_MARKER}`
  }
}

function releasedPair(overrides: Partial<MentoredPairRecord> = {}): MentoredPairRecord {
  return {
    worktreeId: WORKTREE_ID,
    runId: 'run_old',
    workerHandle: 'term_worker',
    mentorHandle: 'term_mentor_old',
    workerPtyId: 'pty_worker',
    workerTabId: 'worker-tab',
    mentorTabId: 'mentor-tab-old',
    mentorSurfaceRemote: false,
    mentorSurfaceClosed: true,
    workerAgent: 'pi',
    mentorAgent: 'claude',
    layout: 'split',
    status: 'released',
    releasedAt: 100,
    lastTurnCount: 3,
    barDismissed: false,
    workerPromptDelivered: true,
    retry: null,
    createdAt: 10,
    ...overrides
  }
}

describe('reenableMentoredMentor', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    _resetMentoredPairsForTest()
    vi.stubGlobal('window', { api: { telemetryTrack: track } })
    const storage = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key)
    })
    store.tabsByWorktree = {
      [WORKTREE_ID]: [{ id: 'worker-tab', ptyId: 'pty_worker', launchAgent: 'pi' }]
    }
    store.unifiedTabsByWorktree = {
      [WORKTREE_ID]: [{ id: 'worker-tab', entityId: 'worker-tab', groupId: 'group-1' }]
    }
    store.activeGroupIdByWorktree = { [WORKTREE_ID]: 'group-1' }
    store.createEmptySplitGroup.mockReturnValue('group-2')
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('creates a new Run, launches a new read-only Mentor with continuation prompt, and returns to active', async () => {
    upsertMentoredPair(releasedPair({ retry: releasedRetryContext() }))
    let terminalListCalls = 0
    mockCallRuntimeRpc.mockImplementation(async (_target: unknown, method: string) => {
      if (method === 'terminal.list') {
        terminalListCalls += 1
        if (terminalListCalls === 1) {
          return {
            terminals: [
              {
                handle: 'term_worker',
                ptyId: 'pty_worker',
                tabId: 'worker-tab',
                agentIdentity: 'pi',
                connected: true
              }
            ]
          }
        }
        return {
          terminals: [
            {
              handle: 'term_worker',
              ptyId: 'pty_worker',
              tabId: 'worker-tab',
              agentIdentity: 'pi',
              connected: true
            },
            {
              handle: 'term_mentor_new',
              ptyId: 'pty_mentor_new',
              tabId: 'mentor-tab-new',
              agentIdentity: 'claude',
              connected: true
            }
          ]
        }
      }
      if (method === 'orchestration.runCreate') {
        return { run: { id: 'run_new' } }
      }
      return {}
    })
    mockLaunchAgentInNewTab.mockReturnValue({
      surface: { kind: 'local-terminal', tabId: 'mentor-tab-new' },
      promptDeliveryResult: Promise.resolve({ delivered: true, failureNotified: false })
    })

    const outcome = await reenableMentoredMentor(WORKTREE_ID, { layout: 'tabs' })

    expect(outcome).toEqual({ ok: true })
    expect(mockLaunchAgentInNewTab).toHaveBeenCalledWith(
      expect.objectContaining({
        agent: 'claude',
        worktreeId: WORKTREE_ID,
        groupId: 'group-1'
      })
    )
    const launchedPrompt = String(mockLaunchAgentInNewTab.mock.calls[0][0].prompt)
    expect(launchedPrompt).toContain('run_new')
    expect(launchedPrompt).toContain('run_old')
    expect(launchedPrompt).toContain('term_worker')
    expect(launchedPrompt).toContain('重新加入当前工作区')
    expect(launchedPrompt).not.toContain(LAUNCH_NOTE_MARKER)
    expect(mockCallRuntimeRpc).toHaveBeenCalledWith(
      { kind: 'local' },
      'orchestration.send',
      expect.objectContaining({
        to: 'term_worker',
        from: 'term_mentor_new',
        run: 'run_new',
        subject: 'Mentor re-enabled'
      }),
      expect.anything()
    )
    const active = getMentoredPair(WORKTREE_ID)
    expect(active).toMatchObject({
      status: 'active',
      runId: 'run_new',
      mentorHandle: 'term_mentor_new',
      mentorTabId: 'mentor-tab-new',
      layout: 'tabs',
      releasedAt: null
    })
    expect(readSavedMentoredPairs()).toMatchObject([
      { worktreeId: WORKTREE_ID, runId: 'run_new', status: 'active' }
    ])
  })

  it('preserves continuation prompt and Worker notification when retrying a failed re-enable', async () => {
    upsertMentoredPair(releasedPair({ layout: 'tabs', retry: releasedRetryContext() }))
    mockCallRuntimeRpc.mockImplementation((_target: unknown, method: string) => {
      if (method === 'terminal.list') {
        return Promise.resolve({
          terminals: [
            {
              handle: 'term_worker',
              ptyId: 'pty_worker',
              worktreeId: WORKTREE_ID,
              agentIdentity: 'pi',
              tabId: 'worker-tab',
              processIncarnation: 'inc-w',
              connected: true
            },
            {
              handle: 'term_mentor_retry',
              ptyId: 'pty_mentor_retry',
              worktreeId: WORKTREE_ID,
              agentIdentity: 'claude',
              tabId: 'mentor-tab-retry',
              processIncarnation: 'inc-m-retry',
              connected: true
            }
          ]
        })
      }
      if (method === 'orchestration.runCreate') {
        return Promise.resolve({ run: { id: 'run_new' } })
      }
      return Promise.resolve({})
    })
    mockLaunchAgentInNewTab.mockReturnValueOnce(null)

    const first = await reenableMentoredMentor(WORKTREE_ID)
    expect(first).toEqual({ ok: false, reason: 'mentor-failed' })
    expect(getMentoredPair(WORKTREE_ID)).toMatchObject({
      status: 'mentor-failed',
      runId: 'run_new',
      retry: expect.objectContaining({ reenable: true, previousRunId: 'run_old' })
    })

    mockLaunchAgentInNewTab.mockReturnValueOnce({
      surface: { kind: 'local-terminal', tabId: 'mentor-tab-retry' },
      promptDeliveryResult: Promise.resolve({ delivered: true, failureNotified: false })
    })
    const retried = await retryMentoredPairLaunch(WORKTREE_ID)
    expect(retried).toBe(true)

    const retryPrompt = String(mockLaunchAgentInNewTab.mock.calls[1][0].prompt)
    expect(retryPrompt).toContain('run_new')
    expect(retryPrompt).toContain('run_old')
    expect(retryPrompt).toContain('term_worker')
    expect(retryPrompt).toContain('重新加入当前工作区')
    expect(retryPrompt).not.toContain(LAUNCH_NOTE_MARKER)
    for (const call of mockLaunchAgentInNewTab.mock.calls) {
      expect(String(call[0].prompt)).not.toContain(LAUNCH_NOTE_MARKER)
    }
    expect(mockCallRuntimeRpc).toHaveBeenCalledWith(
      { kind: 'local' },
      'orchestration.send',
      expect.objectContaining({
        to: 'term_worker',
        from: 'term_mentor_retry',
        run: 'run_new',
        subject: 'Mentor re-enabled'
      }),
      expect.anything()
    )
    expect(getMentoredPair(WORKTREE_ID)?.status).toBe('active')
  })

  it('does not fall back to a plain shell tab when restored released pair has null tab ids', async () => {
    store.tabsByWorktree[WORKTREE_ID] = [{ id: 'shell-tab', ptyId: 'pty_shell' }]
    upsertMentoredPair(
      releasedPair({
        workerTabId: null,
        mentorTabId: null,
        workerPtyId: 'pty_stale'
      })
    )
    mockCallRuntimeRpc.mockImplementation((_target: unknown, method: string) => {
      if (method === 'terminal.list') {
        return Promise.resolve({
          terminals: [
            {
              handle: 'term_shell',
              ptyId: 'pty_shell',
              worktreeId: WORKTREE_ID,
              agentIdentity: 'shell',
              tabId: 'shell-tab',
              connected: true
            },
            {
              handle: 'term_worker_live',
              ptyId: 'pty_worker_live',
              worktreeId: WORKTREE_ID,
              agentIdentity: 'pi',
              tabId: 'other-worker-tab',
              connected: true
            },
            {
              handle: 'term_mentor_new',
              ptyId: 'pty_mentor_new',
              worktreeId: WORKTREE_ID,
              agentIdentity: 'claude',
              tabId: 'mentor-tab-new',
              connected: true
            }
          ]
        })
      }
      if (method === 'orchestration.runCreate') {
        return Promise.resolve({ run: { id: 'run_new' } })
      }
      return Promise.resolve({})
    })
    mockLaunchAgentInNewTab.mockReturnValue({
      surface: { kind: 'local-terminal', tabId: 'mentor-tab-new' },
      promptDeliveryResult: Promise.resolve({ delivered: true, failureNotified: false })
    })

    const outcome = await reenableMentoredMentor(WORKTREE_ID)
    expect(outcome).toEqual({ ok: true })
    expect(getMentoredPair(WORKTREE_ID)?.workerHandle).toBe('term_worker_live')
  })

  it('keeps the released record intact when no live Worker terminal is running', async () => {
    vi.useFakeTimers()
    try {
      upsertMentoredPair(releasedPair())
      mockCallRuntimeRpc.mockResolvedValue({ terminals: [] })

      const pending = reenableMentoredMentor(WORKTREE_ID)
      await vi.advanceTimersByTimeAsync(2_500)
      const outcome = await pending

      expect(outcome).toEqual({ ok: false, reason: 'worker-missing' })
      expect(getMentoredPair(WORKTREE_ID)?.status).toBe('released')
      expect(mockLaunchAgentInNewTab).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('excludes released and degraded pairs from active deliver-gate mentor handles', () => {
    expect(activeMentoredPairMentorHandle(releasedPair({ status: 'active' }))).toBe(
      'term_mentor_old'
    )
    expect(activeMentoredPairMentorHandle(releasedPair({ status: 'launching' }))).toBe(
      'term_mentor_old'
    )
    expect(activeMentoredPairMentorHandle(releasedPair({ status: 'released' }))).toBeNull()
    expect(activeMentoredPairMentorHandle(releasedPair({ status: 'degraded' }))).toBeNull()
    expect(activeMentoredPairMentorHandle(releasedPair({ status: 'mentor-failed' }))).toBeNull()
  })
})
