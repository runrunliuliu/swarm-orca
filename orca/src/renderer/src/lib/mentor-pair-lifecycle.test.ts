import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const {
  mockCallRuntimeRpc,
  mockCloseTerminalTab,
  mockDeliverSubmittedLaunchPromptWhenReady,
  mockRetryMentoredPairLaunch,
  mockSuppressPtyExit,
  mockConsumeSuppressedPtyExit,
  mockMoveUnifiedTabToGroup,
  mockSetTabCustomTitle,
  storeState
} = vi.hoisted(() => {
  const mockSuppressPtyExit = vi.fn()
  const mockConsumeSuppressedPtyExit = vi.fn()
  const mockMoveUnifiedTabToGroup = vi.fn()
  const mockSetTabCustomTitle = vi.fn()
  const storeState: {
    tabsByWorktree: Record<string, { id: string; ptyId?: string | null }[]>
    ptyIdsByTabId: Record<string, string[]>
    unifiedTabsByWorktree: Record<string, { id: string; entityId?: string; groupId: string }[]>
    groupsByWorktree: Record<string, { id: string }[]>
    suppressPtyExit: typeof mockSuppressPtyExit
    consumeSuppressedPtyExit: typeof mockConsumeSuppressedPtyExit
    moveUnifiedTabToGroup: typeof mockMoveUnifiedTabToGroup
    setTabCustomTitle: typeof mockSetTabCustomTitle
  } = {
    tabsByWorktree: {},
    ptyIdsByTabId: {},
    unifiedTabsByWorktree: {},
    groupsByWorktree: {},
    suppressPtyExit: mockSuppressPtyExit,
    consumeSuppressedPtyExit: mockConsumeSuppressedPtyExit,
    moveUnifiedTabToGroup: mockMoveUnifiedTabToGroup,
    setTabCustomTitle: mockSetTabCustomTitle
  }
  return {
    mockCallRuntimeRpc: vi.fn(),
    mockCloseTerminalTab: vi.fn(),
    mockDeliverSubmittedLaunchPromptWhenReady: vi.fn(),
    mockRetryMentoredPairLaunch: vi.fn(),
    mockSuppressPtyExit,
    mockConsumeSuppressedPtyExit,
    mockMoveUnifiedTabToGroup,
    mockSetTabCustomTitle,
    storeState
  }
})

vi.mock('@/store', () => ({
  useAppStore: { getState: () => storeState }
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
const mockPtyKill = vi.fn()
const lifecycleEvent = {
  layout: 'split',
  worker_agent_kind: 'pi',
  mentor_agent_kind: 'claude-code'
}

beforeEach(() => {
  mockPtyKill.mockReset().mockResolvedValue(undefined)
  vi.stubGlobal('window', {
    api: { telemetryTrack: track, pty: { kill: mockPtyKill } }
  })
  storeState.tabsByWorktree = {
    [WORKTREE_ID]: [
      { id: 'worker-tab', ptyId: 'pty_worker' },
      { id: 'mentor-tab', ptyId: 'pty_mentor' }
    ]
  }
  storeState.ptyIdsByTabId = { 'mentor-tab': ['pty_mentor'] }
  storeState.unifiedTabsByWorktree = {
    [WORKTREE_ID]: [
      { id: 'worker-tab', entityId: 'worker-tab', groupId: 'group-left' },
      { id: 'mentor-tab', entityId: 'mentor-tab', groupId: 'group-right' }
    ]
  }
  storeState.groupsByWorktree = {
    [WORKTREE_ID]: [{ id: 'group-left' }, { id: 'group-right' }]
  }
})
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

  it('a failed local PTY stop keeps the record active and never unbinds the Run', async () => {
    upsertMentoredPair(pairRecord({ mentorPtyId: 'pty_mentor' }))
    mockPtyKill.mockRejectedValueOnce(new Error('kill failed'))

    const result = await releaseMentoredMentor(WORKTREE_ID)

    expect(result).toEqual({ ok: false, reason: 'close-failed' })
    expect(mockSuppressPtyExit).toHaveBeenCalledWith('pty_mentor')
    expect(mockConsumeSuppressedPtyExit).toHaveBeenCalledWith('pty_mentor')
    expect(getMentoredPair(WORKTREE_ID)?.status).toBe('active')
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

  it('stops local Mentor PTY with keepHistory, merges split into Worker group, unbinds Run, and keeps released record', async () => {
    upsertMentoredPair(pairRecord({ mentorPtyId: 'pty_mentor' }))
    mockCallRuntimeRpc.mockImplementation((_target: unknown, method: string) =>
      method === 'orchestration.inbox' ? Promise.resolve({ count: 5 }) : Promise.resolve({})
    )

    const result = await releaseMentoredMentor(WORKTREE_ID)

    expect(result).toEqual({ ok: true })
    expect(mockCloseTerminalTab).not.toHaveBeenCalled()
    expect(mockSuppressPtyExit).toHaveBeenCalledWith('pty_mentor')
    expect(mockPtyKill).toHaveBeenCalledWith('pty_mentor', { keepHistory: true })
    expect(mockMoveUnifiedTabToGroup).toHaveBeenCalledWith('mentor-tab', 'group-left', {
      activate: false,
      recordInteraction: false
    })
    expect(mockSetTabCustomTitle).toHaveBeenCalledWith('mentor-tab', 'Mentor (stopped)', {
      recordInteraction: false
    })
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
      'orchestration.runUnbind',
      'orchestration.inbox',
      'orchestration.mentoredPairPatch'
    ])
    // The released state is also written to the runtime row, guarded by the
    // pair's Run id so a stale release cannot land on a re-enabled pair (#599).
    expect(mockCallRuntimeRpc).toHaveBeenCalledWith(
      { kind: 'local' },
      'orchestration.mentoredPairPatch',
      expect.objectContaining({
        worktreeId: WORKTREE_ID,
        runId: 'run_1',
        patch: expect.objectContaining({ status: 'released' })
      }),
      expect.anything()
    )
    const released = getMentoredPair(WORKTREE_ID)
    expect(released?.status).toBe('released')
    expect(released?.lastTurnCount).toBe(5)
    expect(released?.releasedAt).toEqual(expect.any(Number))
    expect(released?.barDismissed).toBe(false)
    expect(track).toHaveBeenLastCalledWith('mentored_pair_lifecycle', {
      ...lifecycleEvent,
      action: 'release',
      status: 'released'
    })
  })

  it('keeps Mentor tab in Worker group for tabs layout even when another split group exists', async () => {
    storeState.unifiedTabsByWorktree[WORKTREE_ID] = [
      { id: 'worker-tab', entityId: 'worker-tab', groupId: 'group-left' },
      { id: 'mentor-tab', entityId: 'mentor-tab', groupId: 'group-left' }
    ]
    storeState.groupsByWorktree[WORKTREE_ID] = [{ id: 'group-left' }, { id: 'group-other' }]
    upsertMentoredPair(pairRecord({ layout: 'tabs', mentorPtyId: 'pty_mentor' }))
    mockCallRuntimeRpc.mockImplementation((_target: unknown, method: string, params: unknown) => {
      if (method === 'orchestration.inbox') {
        expect(params).toEqual({ run: 'run_1', terminal: 'run:run_1', limit: 200 })
        return Promise.resolve({
          count: 3,
          messages: [
            { id: 'm1', run_id: 'run_1', subject: 'Re: plan-gate', sequence: 1 },
            { id: 'm2', run_id: 'run_1', subject: 'Re: review-gate', sequence: 2 },
            { id: 'm3', run_id: 'run_1', subject: 'Mentor released', sequence: 3 }
          ]
        })
      }
      return Promise.resolve({})
    })

    const result = await releaseMentoredMentor(WORKTREE_ID)

    expect(result).toEqual({ ok: true })
    expect(mockMoveUnifiedTabToGroup).not.toHaveBeenCalled()
    expect(getMentoredPair(WORKTREE_ID)?.lastTurnCount).toBe(2)
  })

  it('refuses to release a pair whose launch is still in flight', async () => {
    upsertMentoredPair(pairRecord({ status: 'launching', runId: null, mentorHandle: null }))

    const result = await releaseMentoredMentor(WORKTREE_ID)

    expect(result).toEqual({ ok: false, reason: 'launching' })
    expect(getMentoredPair(WORKTREE_ID)).toBeDefined()
    expect(mockCloseTerminalTab).not.toHaveBeenCalled()
    expect(mockPtyKill).not.toHaveBeenCalled()
    expect(mockCallRuntimeRpc).not.toHaveBeenCalled()
  })

  it('a failed unbind keeps the record so the release can be retried without stopping PTY twice', async () => {
    upsertMentoredPair(pairRecord({ mentorPtyId: 'pty_mentor' }))
    mockCallRuntimeRpc.mockImplementation((_target: unknown, method: string) => {
      if (method === 'orchestration.runUnbind') {
        return Promise.reject(new Error('refused'))
      }
      return Promise.resolve({})
    })

    const result = await releaseMentoredMentor(WORKTREE_ID)

    expect(result).toEqual({ ok: false, reason: 'unbind-failed' })
    expect(getMentoredPair(WORKTREE_ID)?.status).toBe('active')
    expect(track).toHaveBeenLastCalledWith('mentored_pair_lifecycle', {
      ...lifecycleEvent,
      action: 'release',
      status: 'active',
      failure: 'unbind-failed'
    })

    mockCallRuntimeRpc.mockResolvedValue({ count: 3 })
    await expect(releaseMentoredMentor(WORKTREE_ID)).resolves.toEqual({ ok: true })
    expect(mockPtyKill).toHaveBeenCalledOnce()
    expect(mockCallRuntimeRpc.mock.calls.map((call) => call[1])).toEqual([
      'orchestration.send',
      'orchestration.runUnbind',
      'orchestration.runUnbind',
      'orchestration.inbox',
      'orchestration.mentoredPairPatch'
    ])
    expect(getMentoredPair(WORKTREE_ID)?.status).toBe('released')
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
      'orchestration.runUnbind',
      'orchestration.mentoredPairDelete'
    ])
    expect(mockCallRuntimeRpc).toHaveBeenCalledWith(
      { kind: 'local' },
      'orchestration.mentoredPairDelete',
      { worktreeId: WORKTREE_ID },
      expect.anything()
    )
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
