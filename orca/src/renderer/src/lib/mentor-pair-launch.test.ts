import { beforeEach, describe, expect, it, vi } from 'vitest'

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

import { launchMentoredPairAfterCreate } from './mentor-pair-launch'
import type { WorktreeCreationRequest } from './pending-worktree-creation'

const WORKTREE_ID = 'wt-1'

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
  beforeEach(() => {
    vi.clearAllMocks()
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
    mockDeliverSubmittedLaunchPromptWhenReady.mockResolvedValue(undefined)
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
  })
})
