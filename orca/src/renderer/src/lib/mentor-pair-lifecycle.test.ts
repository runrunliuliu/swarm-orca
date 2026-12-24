import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const {
  mockCallRuntimeRpc,
  mockCloseTerminalTab,
  mockDeliverSubmittedLaunchPromptWhenReady,
  mockRetryMentoredPairLaunch
} = vi.hoisted(() => ({
  mockCallRuntimeRpc: vi.fn(),
  mockCloseTerminalTab: vi.fn(),
  mockDeliverSubmittedLaunchPromptWhenReady: vi.fn(),
  mockRetryMentoredPairLaunch: vi.fn()
}))

vi.mock('@/store', () => ({
  useAppStore: { getState: () => ({}) }
}))

vi.mock('@/runtime/runtime-rpc-client', () => ({
  callRuntimeRpc: mockCallRuntimeRpc
}))

vi.mock('@/components/terminal/terminal-tab-actions', () => ({
  closeTerminalTab: mockCloseTerminalTab
}))

vi.mock('@/lib/swarm-launch-prompt-delivery', () => ({
  deliverSubmittedLaunchPromptWhenReady: mockDeliverSubmittedLaunchPromptWhenReady
}))

vi.mock('@/lib/mentor-pair-launch', () => ({
  retryMentoredPairLaunch: mockRetryMentoredPairLaunch,
  runtimeTargetForWorktree: () => ({ kind: 'local' })
}))

import {
  degradeMentoredPairToSingleAgent,
  releaseMentoredMentor,
  retryMentoredMentor
} from './mentor-pair-lifecycle'
import {
  getMentoredPair,
  upsertMentoredPair,
  _resetMentoredPairsForTest,
  type MentoredPairRecord
} from './mentor-pair-state'

const WORKTREE_ID = 'wt-1'
const track = vi.fn()
const lifecycleEvent = {
  layout: 'split',
  worker_agent_kind: 'pi',
  mentor_agent_kind: 'claude-code'
}

beforeEach(() => vi.stubGlobal('window', { api: { telemetryTrack: track } }))
afterEach(() => vi.unstubAllGlobals())

function pairRecord(overrides: Partial<MentoredPairRecord> = {}): MentoredPairRecord {
  return {
    worktreeId: WORKTREE_ID,
    runId: 'run_1',
    workerHandle: 'term_worker',
    mentorHandle: 'term_mentor',
    workerPtyId: 'pty_worker',
    workerTabId: 'worker-tab',
    mentorTabId: 'mentor-tab',
    mentorSurfaceRemote: false,
    workerAgent: 'pi',
    mentorAgent: 'claude',
    layout: 'split',
    status: 'active',
    workerPromptDelivered: true,
    retry: {
      objective: 'ship it',
      workerAgent: 'pi',
      primaryTabId: null,
      backendSpawned: false,
      issueUrl: null,
      repoPath: '/repo',
      baseRef: 'main',
      note: ''
    },
    createdAt: 0,
    ...overrides
  }
}

/** The mocked `closeTerminalTab` is fire-and-forget: pick the outcome the test
 *  needs by calling the matching callback. */
function closeOutcome(outcome: 'closed' | 'cancel'): void {
  mockCloseTerminalTab.mockImplementation(
    (_tabId: string, options?: { onClosed?: () => void; onCancel?: () => void }) => {
      if (outcome === 'closed') {
        options?.onClosed?.()
      } else {
        options?.onCancel?.()
      }
    }
  )
}

describe('releaseMentoredMentor', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    _resetMentoredPairsForTest()
    mockCallRuntimeRpc.mockResolvedValue({})
    mockDeliverSubmittedLaunchPromptWhenReady.mockResolvedValue(undefined)
    mockRetryMentoredPairLaunch.mockResolvedValue(true)
    closeOutcome('closed')
  })

  it('a cancelled close keeps the record and never unbinds the Run', async () => {
    upsertMentoredPair(pairRecord())
    closeOutcome('cancel')

    const result = await releaseMentoredMentor(WORKTREE_ID)

    expect(result).toEqual({ ok: false, reason: 'close-failed' })
    expect(getMentoredPair(WORKTREE_ID)).toBeDefined()
    // The Worker must not be told the Mentor left while its pane is still up.
    expect(mockCallRuntimeRpc).not.toHaveBeenCalledWith(
      expect.anything(),
      'orchestration.send',
      expect.anything(),
      expect.anything()
    )
    expect(mockCallRuntimeRpc).not.toHaveBeenCalledWith(
      expect.anything(),
      'orchestration.runUnbind',
      expect.anything(),
      expect.anything()
    )
  })

  it('closes the surface, notifies the bound Worker, unbinds the Run by id, then drops the record', async () => {
    upsertMentoredPair(pairRecord())

    const result = await releaseMentoredMentor(WORKTREE_ID)

    expect(result).toEqual({ ok: true })
    expect(mockCloseTerminalTab).toHaveBeenCalledWith(
      'mentor-tab',
      expect.objectContaining({ force: true, reason: 'user' })
    )
    expect(mockCallRuntimeRpc).toHaveBeenCalledWith(
      { kind: 'local' },
      'orchestration.send',
      expect.objectContaining({ to: 'term_worker', run: 'run_1' }),
      expect.anything()
    )
    expect(mockCallRuntimeRpc).toHaveBeenCalledWith(
      { kind: 'local' },
      'orchestration.runUnbind',
      { run: 'run_1', from: 'term_worker' },
      expect.anything()
    )
    expect(mockCallRuntimeRpc.mock.calls.map((call) => call[1])).toEqual([
      'orchestration.send',
      'orchestration.runUnbind'
    ])
    expect(getMentoredPair(WORKTREE_ID)).toBeUndefined()
    expect(track).toHaveBeenLastCalledWith('mentored_pair_lifecycle', {
      ...lifecycleEvent,
      action: 'release',
      status: 'released'
    })
  })

  it('refuses to release a pair whose launch is still in flight', async () => {
    upsertMentoredPair(pairRecord({ status: 'launching', runId: null, mentorHandle: null }))

    const result = await releaseMentoredMentor(WORKTREE_ID)

    expect(result).toEqual({ ok: false, reason: 'launching' })
    expect(getMentoredPair(WORKTREE_ID)).toBeDefined()
    expect(mockCloseTerminalTab).not.toHaveBeenCalled()
    expect(mockCallRuntimeRpc).not.toHaveBeenCalled()
  })

  it('a failed unbind keeps the record so the release can be retried', async () => {
    upsertMentoredPair(pairRecord())
    mockCallRuntimeRpc.mockImplementation((_target: unknown, method: string) => {
      if (method === 'orchestration.runUnbind') {
        return Promise.reject(new Error('refused'))
      }
      return Promise.resolve({})
    })

    const result = await releaseMentoredMentor(WORKTREE_ID)

    expect(result).toEqual({ ok: false, reason: 'unbind-failed' })
    expect(getMentoredPair(WORKTREE_ID)).toBeDefined()
    expect(track).toHaveBeenLastCalledWith('mentored_pair_lifecycle', {
      ...lifecycleEvent,
      action: 'release',
      status: 'active',
      failure: 'unbind-failed'
    })

    mockCallRuntimeRpc.mockResolvedValue({})
    await expect(releaseMentoredMentor(WORKTREE_ID)).resolves.toEqual({ ok: true })
    expect(mockCloseTerminalTab).toHaveBeenCalledOnce()
    expect(mockCallRuntimeRpc.mock.calls.map((call) => call[1])).toEqual([
      'orchestration.send',
      'orchestration.runUnbind',
      'orchestration.runUnbind'
    ])
  })

  it('is a no-op for a worktree with no live pair', async () => {
    expect(await releaseMentoredMentor(WORKTREE_ID)).toEqual({ ok: true })
    expect(mockCloseTerminalTab).not.toHaveBeenCalled()
  })
})

describe('degradeMentoredPairToSingleAgent', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    _resetMentoredPairsForTest()
    mockCallRuntimeRpc.mockResolvedValue({})
    mockDeliverSubmittedLaunchPromptWhenReady.mockResolvedValue('submitted')
    closeOutcome('closed')
  })

  it('hands the Worker the single-agent prompt only when its prompt never went out', async () => {
    upsertMentoredPair(pairRecord({ status: 'mentor-failed', workerPromptDelivered: false }))

    const result = await degradeMentoredPairToSingleAgent(WORKTREE_ID)

    expect(result).toEqual({ ok: true })
    expect(mockDeliverSubmittedLaunchPromptWhenReady).toHaveBeenCalledWith(
      expect.objectContaining({
        tabId: 'worker-tab',
        ptyId: 'pty_worker',
        agent: 'pi'
      })
    )
    const prompt = mockDeliverSubmittedLaunchPromptWhenReady.mock.calls[0][0].content as string
    expect(prompt).toContain('/repo')
    expect(prompt).not.toContain('run_1')
    expect(mockCallRuntimeRpc.mock.calls.map((call) => call[1])).toEqual([
      'orchestration.send',
      'orchestration.runUnbind'
    ])
    expect(getMentoredPair(WORKTREE_ID)).toBeUndefined()
    expect(track).toHaveBeenLastCalledWith('mentored_pair_lifecycle', {
      ...lifecycleEvent,
      action: 'degrade',
      status: 'degraded'
    })
  })

  it('never pastes twice: a delivered Worker prompt stays delivered', async () => {
    upsertMentoredPair(pairRecord({ status: 'mentor-failed', workerPromptDelivered: true }))

    await degradeMentoredPairToSingleAgent(WORKTREE_ID)

    expect(mockDeliverSubmittedLaunchPromptWhenReady).not.toHaveBeenCalled()
    expect(getMentoredPair(WORKTREE_ID)).toBeUndefined()
  })

  it('a cancelled close keeps the record so the Worker is not orphaned silently', async () => {
    upsertMentoredPair(pairRecord({ status: 'mentor-failed' }))
    closeOutcome('cancel')

    const result = await degradeMentoredPairToSingleAgent(WORKTREE_ID)

    expect(result).toEqual({ ok: false, reason: 'close-failed' })
    expect(getMentoredPair(WORKTREE_ID)).toBeDefined()
    expect(mockCallRuntimeRpc).not.toHaveBeenCalledWith(
      expect.anything(),
      'orchestration.send',
      expect.anything(),
      expect.anything()
    )
    expect(mockDeliverSubmittedLaunchPromptWhenReady).not.toHaveBeenCalled()
  })
})

describe('retryMentoredMentor', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    _resetMentoredPairsForTest()
    mockCallRuntimeRpc.mockResolvedValue({})
    mockRetryMentoredPairLaunch.mockResolvedValue(true)
    closeOutcome('closed')
  })

  it('closes the half-open Mentor tab and relaunches only the Mentor half', async () => {
    upsertMentoredPair(pairRecord({ status: 'mentor-failed' }))

    await retryMentoredMentor(WORKTREE_ID)

    expect(mockCloseTerminalTab).toHaveBeenCalledWith('mentor-tab', expect.anything())
    expect(mockRetryMentoredPairLaunch).toHaveBeenCalledWith(WORKTREE_ID)
    const record = getMentoredPair(WORKTREE_ID)
    expect(record?.mentorTabId).toBeNull()
    expect(record?.mentorHandle).toBeNull()
  })

  it('does not close a live Mentor surface on an active pair', async () => {
    upsertMentoredPair(pairRecord({ status: 'active' }))

    await retryMentoredMentor(WORKTREE_ID)

    expect(mockCloseTerminalTab).not.toHaveBeenCalled()
    expect(mockRetryMentoredPairLaunch).toHaveBeenCalledWith(WORKTREE_ID)
  })

  it('a cancelled close aborts the retry instead of stacking a second Mentor', async () => {
    upsertMentoredPair(pairRecord({ status: 'mentor-failed' }))
    closeOutcome('cancel')

    await retryMentoredMentor(WORKTREE_ID)

    expect(mockRetryMentoredPairLaunch).not.toHaveBeenCalled()
    const record = getMentoredPair(WORKTREE_ID)
    expect(record?.mentorTabId).toBe('mentor-tab')
    expect(record?.mentorHandle).toBe('term_mentor')
  })
})
