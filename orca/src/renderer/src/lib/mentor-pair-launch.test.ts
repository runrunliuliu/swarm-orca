import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { eventSchemas } from '../../../shared/telemetry-events'

const {
  mockCallRuntimeRpc,
  mockLaunchAgentInNewTab,
  mockDeliverSubmittedLaunchPromptWhenReady,
  mockReportAgentPromptDeliveryFailure,
  mockCreateEmptySplitGroup,
  mockGetRuntimeEnvironmentId,
  store
} = vi.hoisted(() => ({
  mockCallRuntimeRpc: vi.fn(),
  mockLaunchAgentInNewTab: vi.fn(),
  mockDeliverSubmittedLaunchPromptWhenReady: vi.fn(),
  mockReportAgentPromptDeliveryFailure: vi.fn(),
  mockCreateEmptySplitGroup: vi.fn(),
  mockGetRuntimeEnvironmentId: vi.fn((): string | null => null),
  store: {
    repos: [] as { id: string; path: string }[],
    tabsByWorktree: {} as Record<string, { id: string; launchAgent?: string }[]>,
    unifiedTabsByWorktree: {} as Record<string, { id: string; groupId?: string }[]>,
    activeGroupIdByWorktree: {} as Record<string, string>,
    createEmptySplitGroup: vi.fn()
  }
}))

vi.mock('@/store', () => ({
  useAppStore: { getState: () => store }
}))

vi.mock('@/runtime/runtime-rpc-client', () => ({
  callRuntimeRpc: mockCallRuntimeRpc
}))

vi.mock('@/lib/worktree-runtime-owner', () => ({
  getRuntimeEnvironmentIdForWorktree: mockGetRuntimeEnvironmentId
}))

vi.mock('@/lib/launch-agent-in-new-tab', () => ({
  launchAgentInNewTab: mockLaunchAgentInNewTab
}))

vi.mock('@/lib/swarm-launch-prompt-delivery', () => ({
  deliverSubmittedLaunchPromptWhenReady: mockDeliverSubmittedLaunchPromptWhenReady
}))

vi.mock('@/lib/agent-prompt-delivery-failure', () => ({
  reportAgentPromptDeliveryFailure: mockReportAgentPromptDeliveryFailure
}))

import {
  launchMentoredPairAfterCreate,
  retryMentoredPairLaunch
} from './mentor-pair-launch'
import { WORKER_TERMINAL_WAIT_MS } from './mentor-pair-runtime'
import { readSavedMentoredPairs } from './mentor-pair-persistence'
import {
  getMentoredPair,
  upsertMentoredPair,
  _resetMentoredPairsForTest,
  type MentoredPairRecord
} from './mentor-pair-state'
import type { WorktreeCreationRequest } from './pending-worktree-creation'

const WORKTREE_ID = 'wt-1'
const lifecycleEvent = {
  layout: 'split',
  worker_agent_kind: 'pi',
  mentor_agent_kind: 'claude-code'
}
const track = vi.fn()

function terminal(overrides: Record<string, unknown>) {
  return {
    handle: 'term_x',
    ptyId: 'pty_x',
    tabId: null,
    agentIdentity: null,
    connected: true,
    ...overrides
  }
}

function requestWithMentored(): WorktreeCreationRequest {
  return {
    repoId: 'repo-1',
    name: 'mentored-ws',
    agent: 'pi',
    mentoredLaunch: { mentorAgent: 'claude', layout: 'split' }
  } as WorktreeCreationRequest
}

describe('launchMentoredPairAfterCreate', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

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
    mockGetRuntimeEnvironmentId.mockReturnValue(null)
    store.repos = [{ id: 'repo-1', path: '/repo' }]
    store.tabsByWorktree = {
      [WORKTREE_ID]: [{ id: 'worker-tab', launchAgent: 'pi' }]
    }
    store.unifiedTabsByWorktree = {
      [WORKTREE_ID]: [{ id: 'worker-tab', groupId: 'group-1' }]
    }
    store.activeGroupIdByWorktree = { [WORKTREE_ID]: 'group-1' }
    store.createEmptySplitGroup.mockReturnValue('group-2')
    mockCreateEmptySplitGroup.mockImplementation(store.createEmptySplitGroup)
    mockLaunchAgentInNewTab.mockReturnValue({
      surface: { kind: 'local-terminal', tabId: 'mentor-tab' }
    })
    mockDeliverSubmittedLaunchPromptWhenReady.mockResolvedValue('submitted')
    mockCallRuntimeRpc.mockImplementation((_target: unknown, method: string) => {
      if (method === 'terminal.list') {
        return Promise.resolve({
          terminals: [
            terminal({
              handle: 'term_worker',
              ptyId: 'pty_worker',
              tabId: 'worker-tab',
              agentIdentity: 'pi'
            }),
            terminal({
              handle: 'term_mentor',
              ptyId: 'pty_mentor',
              tabId: 'mentor-tab',
              agentIdentity: 'claude'
            })
          ]
        })
      }
      if (method === 'orchestration.runCreate') {
        return Promise.resolve({ run: { id: 'run_1' } })
      }
      return Promise.reject(new Error(`unexpected rpc ${method}`))
    })
  })

  it('returns without touching the runtime when the request carries no mentored launch', async () => {
    const request = { repoId: 'repo-1', name: 'plain', agent: 'pi' } as WorktreeCreationRequest
    await launchMentoredPairAfterCreate({
      request,
      worktreeId: WORKTREE_ID,
      primaryTabId: null,
      backendSpawned: false
    })
    expect(mockCallRuntimeRpc).not.toHaveBeenCalled()
    expect(mockLaunchAgentInNewTab).not.toHaveBeenCalled()
    expect(track).not.toHaveBeenCalled()
  })

  it('creates the Run from the Worker handle, splits the group, and delivers both prompts', async () => {
    await launchMentoredPairAfterCreate({
      request: requestWithMentored(),
      worktreeId: WORKTREE_ID,
      primaryTabId: null,
      backendSpawned: false
    })

    expect(mockCallRuntimeRpc).toHaveBeenCalledWith(
      { kind: 'local' },
      'orchestration.runCreate',
      expect.objectContaining({ from: 'term_worker' }),
      expect.anything()
    )
    expect(store.createEmptySplitGroup).toHaveBeenCalledWith(WORKTREE_ID, 'group-1', 'right')
    expect(mockLaunchAgentInNewTab).toHaveBeenCalledWith(
      expect.objectContaining({
        agent: 'claude',
        worktreeId: WORKTREE_ID,
        groupId: 'group-2',
        promptDelivery: 'submit-after-ready',
        agentSessionLaunchPlan: expect.objectContaining({ route: 'terminal-tui' })
      })
    )
    const mentorCall = mockLaunchAgentInNewTab.mock.calls[0][0]
    expect(mentorCall.prompt).toContain('run_1')
    expect(mentorCall.prompt).toContain('term_worker')

    expect(mockDeliverSubmittedLaunchPromptWhenReady).toHaveBeenCalledWith(
      expect.objectContaining({
        tabId: 'worker-tab',
        ptyId: 'pty_worker',
        agent: 'pi'
      })
    )
    const workerPrompt = mockDeliverSubmittedLaunchPromptWhenReady.mock.calls[0][0]
      .content as string
    expect(workerPrompt).toContain('run_1')
    expect(workerPrompt).toContain('term_mentor')
    expect(track.mock.calls).toEqual([
      ['mentored_pair_lifecycle', { ...lifecycleEvent, action: 'launch', status: 'launching' }],
      ['mentored_pair_lifecycle', { ...lifecycleEvent, action: 'launch', status: 'active' }]
    ])
    for (const [, payload] of track.mock.calls) {
      expect(eventSchemas.mentored_pair_lifecycle.parse(payload)).toEqual(payload)
    }
    // The durable runtime row is written once both prompts are delivered (#599);
    // the default mock refuses it, proving a sync failure cannot fail a launch.
    expect(mockCallRuntimeRpc).toHaveBeenCalledWith(
      { kind: 'local' },
      'orchestration.mentoredPairUpsert',
      expect.objectContaining({
        pair: expect.objectContaining({
          worktreeId: WORKTREE_ID,
          runId: 'run_1',
          source: 'ui',
          status: 'active',
          workerAgent: 'pi',
          mentorAgent: 'claude',
          worker: expect.objectContaining({ handle: 'term_worker', ptyId: 'pty_worker' }),
          mentor: expect.objectContaining({ handle: 'term_mentor', ptyId: 'pty_mentor' })
        })
      }),
      expect.anything()
    )
    expect(readSavedMentoredPairs()).toEqual([
      {
        worktreeId: WORKTREE_ID,
        runId: 'run_1',
        runtimeEnvironmentId: null,
        worker: {
          handle: 'term_worker',
          ptyId: 'pty_worker',
          incarnationId: null,
          executionHostId: null
        },
        mentor: {
          handle: 'term_mentor',
          ptyId: 'pty_mentor',
          incarnationId: null,
          executionHostId: null
        },
        workerAgent: 'pi',
        mentorAgent: 'claude',
        mentorModel: null,
        layout: 'split',
        status: 'active',
        releasedAt: null,
        barDismissed: false,
        createdAt: expect.any(Number)
      }
    ])
  })

  it('splits and delivers prompts when the Worker tab/group lands mid-wait', async () => {
    // The tab and its group are only stamped into the store while the Worker
    // terminal is still being awaited; the pre-await snapshot must not be used.
    store.tabsByWorktree = {}
    store.unifiedTabsByWorktree = {}
    store.activeGroupIdByWorktree = {}
    let polls = 0
    mockCallRuntimeRpc.mockImplementation((_target: unknown, method: string) => {
      if (method === 'terminal.list') {
        polls += 1
        if (polls === 1) {
          store.tabsByWorktree = {
            [WORKTREE_ID]: [{ id: 'worker-tab', launchAgent: 'pi' }]
          }
          store.unifiedTabsByWorktree = {
            [WORKTREE_ID]: [{ id: 'worker-tab', groupId: 'group-1' }]
          }
          store.activeGroupIdByWorktree = { [WORKTREE_ID]: 'group-1' }
          return Promise.resolve({ terminals: [] })
        }
        return Promise.resolve({
          terminals: [
            terminal({
              handle: 'term_worker',
              ptyId: 'pty_worker',
              tabId: 'worker-tab',
              agentIdentity: 'pi'
            }),
            terminal({
              handle: 'term_mentor',
              ptyId: 'pty_mentor',
              tabId: 'mentor-tab',
              agentIdentity: 'claude'
            })
          ]
        })
      }
      if (method === 'orchestration.runCreate') {
        return Promise.resolve({ run: { id: 'run_1' } })
      }
      return Promise.reject(new Error(`unexpected rpc ${method}`))
    })

    await launchMentoredPairAfterCreate({
      request: requestWithMentored(),
      worktreeId: WORKTREE_ID,
      primaryTabId: null,
      backendSpawned: false
    })

    expect(store.createEmptySplitGroup).toHaveBeenCalledWith(WORKTREE_ID, 'group-1', 'right')
    expect(mockLaunchAgentInNewTab).toHaveBeenCalledWith(
      expect.objectContaining({ groupId: 'group-2' })
    )
    expect(mockDeliverSubmittedLaunchPromptWhenReady).toHaveBeenCalledWith(
      expect.objectContaining({ tabId: 'worker-tab', ptyId: 'pty_worker', agent: 'pi' })
    )
  })

  it('delivers the Worker prompt to the web-terminal surface tab on a remote runtime', async () => {
    mockGetRuntimeEnvironmentId.mockReturnValue('env-remote')
    await launchMentoredPairAfterCreate({
      request: requestWithMentored(),
      worktreeId: WORKTREE_ID,
      primaryTabId: null,
      startupTerminalTabId: 'worker-tab',
      backendSpawned: true
    })
    expect(mockDeliverSubmittedLaunchPromptWhenReady).toHaveBeenCalledWith(
      expect.objectContaining({
        tabId: 'web-terminal-worker-tab',
        ptyId: 'pty_worker',
        agent: 'pi'
      })
    )
  })

  it('reports a failed Mentor prompt delivery instead of leaving the rejection unhandled', async () => {
    mockLaunchAgentInNewTab.mockReturnValue({
      surface: { kind: 'local-terminal', tabId: 'mentor-tab' },
      promptDeliveryResult: Promise.reject(new Error('paste failed'))
    })
    await launchMentoredPairAfterCreate({
      request: requestWithMentored(),
      worktreeId: WORKTREE_ID,
      primaryTabId: null,
      backendSpawned: false
    })
    await vi.waitFor(() => {
      expect(mockReportAgentPromptDeliveryFailure).toHaveBeenCalledWith('claude')
    })
    expect(track).toHaveBeenLastCalledWith('mentored_pair_lifecycle', {
      ...lifecycleEvent,
      action: 'launch',
      status: 'mentor-failed',
      failure: 'mentor-prompt'
    })
  })

  it('keeps both panes in the same group for the tabs layout', async () => {
    const request = requestWithMentored()
    request.mentoredLaunch = { mentorAgent: 'claude', layout: 'tabs' }
    await launchMentoredPairAfterCreate({
      request,
      worktreeId: WORKTREE_ID,
      primaryTabId: null,
      backendSpawned: false
    })
    expect(store.createEmptySplitGroup).not.toHaveBeenCalled()
    expect(mockLaunchAgentInNewTab).toHaveBeenCalledWith(
      expect.objectContaining({ groupId: 'group-1' })
    )
  })

  it('stops before the Mentor launch when runCreate fails', async () => {
    mockCallRuntimeRpc.mockImplementation((_target: unknown, method: string) => {
      if (method === 'terminal.list') {
        return Promise.resolve({
          terminals: [
            terminal({
              handle: 'term_worker',
              ptyId: 'pty_worker',
              tabId: 'worker-tab',
              agentIdentity: 'pi'
            })
          ]
        })
      }
      return Promise.reject(new Error('runCreate refused'))
    })
    await launchMentoredPairAfterCreate({
      request: requestWithMentored(),
      worktreeId: WORKTREE_ID,
      primaryTabId: null,
      backendSpawned: false
    })
    expect(mockLaunchAgentInNewTab).not.toHaveBeenCalled()
    expect(mockDeliverSubmittedLaunchPromptWhenReady).not.toHaveBeenCalled()
    expect(track).toHaveBeenLastCalledWith('mentored_pair_lifecycle', {
      ...lifecycleEvent,
      action: 'launch',
      status: 'mentor-failed',
      failure: 'run-create'
    })
  })

  it('records a selected Mentored launch even if the Worker terminal never appears', async () => {
    vi.useFakeTimers()
    mockCallRuntimeRpc.mockResolvedValue({ terminals: [] })
    const launch = launchMentoredPairAfterCreate({
      request: requestWithMentored(),
      worktreeId: WORKTREE_ID,
      primaryTabId: null,
      backendSpawned: false
    })
    await vi.runAllTimersAsync()
    await launch
    expect(track.mock.calls).toEqual([
      ['mentored_pair_lifecycle', { ...lifecycleEvent, action: 'launch', status: 'launching' }],
      [
        'mentored_pair_lifecycle',
        {
          ...lifecycleEvent,
          action: 'launch',
          status: 'mentor-failed',
          failure: 'worker-terminal'
        }
      ]
    ])
  })

  it('records a dropped Worker prompt and leaves the pair available for retry or release', async () => {
    mockDeliverSubmittedLaunchPromptWhenReady.mockResolvedValue('failed')
    await launchMentoredPairAfterCreate({
      request: requestWithMentored(),
      worktreeId: WORKTREE_ID,
      primaryTabId: null,
      backendSpawned: false
    })
    expect(getMentoredPair(WORKTREE_ID)).toMatchObject({
      status: 'mentor-failed',
      workerPromptDelivered: false,
      mentorHandle: 'term_mentor'
    })
    expect(track).toHaveBeenLastCalledWith('mentored_pair_lifecycle', {
      ...lifecycleEvent,
      action: 'launch',
      status: 'mentor-failed',
      failure: 'worker-prompt'
    })
    expect(readSavedMentoredPairs()).toEqual([])
  })

  it('records a mentor-failed pair when the Worker terminal never appears (issue #502)', async () => {
    vi.useFakeTimers()
    try {
      mockCallRuntimeRpc.mockImplementation(() => Promise.resolve({ terminals: [] }))
      const pending = launchMentoredPairAfterCreate({
        request: requestWithMentored(),
        worktreeId: WORKTREE_ID,
        primaryTabId: null,
        backendSpawned: false
      })
      await vi.advanceTimersByTimeAsync(WORKER_TERMINAL_WAIT_MS + 1_000)
      await pending
    } finally {
      vi.useRealTimers()
    }

    const record = getMentoredPair(WORKTREE_ID)
    expect(record?.status).toBe('mentor-failed')
    expect(record?.failure).toBe('worker-terminal')
    expect(mockLaunchAgentInNewTab).not.toHaveBeenCalled()
    expect(mockDeliverSubmittedLaunchPromptWhenReady).not.toHaveBeenCalled()
  })

  it('converges an unexpected post-upsert exception to mentor-failed (issue #502)', async () => {
    mockLaunchAgentInNewTab.mockImplementation(() => {
      throw new Error('mentor launch exploded')
    })

    await launchMentoredPairAfterCreate({
      request: requestWithMentored(),
      worktreeId: WORKTREE_ID,
      primaryTabId: null,
      backendSpawned: false
    })

    const record = getMentoredPair(WORKTREE_ID)
    expect(record?.status).toBe('mentor-failed')
    expect(record?.failure).toBe('launch-error')
  })

  it('converges a retry that throws mid-flight back to mentor-failed (issue #502)', async () => {
    upsertMentoredPair(pairRecord({ status: 'mentor-failed', runId: 'run_1' }))
    mockLaunchAgentInNewTab.mockImplementation(() => {
      throw new Error('mentor relaunch exploded')
    })

    await expect(retryMentoredPairLaunch(WORKTREE_ID)).resolves.toBe(true)

    const record = getMentoredPair(WORKTREE_ID)
    expect(record?.status).toBe('mentor-failed')
    expect(record?.failure).toBe('launch-error')
  })
})

function pairRecord(overrides: Partial<MentoredPairRecord> = {}): MentoredPairRecord {
  return {
    worktreeId: WORKTREE_ID,
    runId: null,
    workerHandle: 'term_worker',
    mentorHandle: null,
    workerPtyId: 'pty_worker',
    workerTabId: 'worker-tab',
    mentorTabId: null,
    mentorSurfaceRemote: false,
    workerAgent: 'pi',
    mentorAgent: 'claude',
    layout: 'split',
    status: 'launching',
    workerPromptDelivered: false,
    retry: {
      objective: 'Mentored pair: mentored-ws',
      workerAgent: 'pi',
      primaryTabId: null,
      backendSpawned: false,
      issueUrl: null,
      repoPath: '/repo',
      baseRef: null,
      note: ''
    },
    createdAt: 0,
    ...overrides
  }
}
