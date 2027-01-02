import { beforeEach, describe, expect, it, vi } from 'vitest'
import { eraseRpcMethods, isStreamingMethod, type RpcContext } from '../core'
import type * as BotDispatchModule from '../../../../shared/bot-dispatch'
import type {
  RankedCandidate,
  RoutingDecisionSnapshot
} from '../../../../shared/agent-quota-routing-types'
import type { BotAgentsResult } from '../../../../shared/bot-remote'

const {
  runBotContextActionMock,
  sendMock,
  webContents,
  getAllWindowsMock,
  ipcListeners,
  contextListeners,
  briefingListeners,
  briefingServiceMock,
  dispatchBotWorktreeMock,
  quotaRoutingServiceMock
} = vi.hoisted(() => {
  const sendMock = vi.fn()
  const webContents = { send: sendMock }
  return {
    runBotContextActionMock: vi.fn(),
    sendMock,
    webContents,
    getAllWindowsMock: vi.fn(() => [{ isDestroyed: () => false, webContents }]),
    ipcListeners: new Map<string, (event: unknown, response: unknown) => void>(),
    contextListeners: new Set<(tabId: string) => void>(),
    briefingListeners: new Set<(event: { generatedAt: number; date: string }) => void>(),
    briefingServiceMock: vi.fn(),
    dispatchBotWorktreeMock: vi.fn(),
    quotaRoutingServiceMock: vi.fn((): unknown => null)
  }
})

vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: getAllWindowsMock
  },
  ipcMain: {
    on: (channel: string, handler: (event: unknown, response: unknown) => void) => {
      ipcListeners.set(channel, handler)
    },
    removeListener: (channel: string) => {
      ipcListeners.delete(channel)
    }
  }
}))

vi.mock('../../../bot-context-service', () => ({
  runBotContextAction: runBotContextActionMock,
  onBotContextChanged: (listener: (tabId: string) => void) => {
    contextListeners.add(listener)
    return () => contextListeners.delete(listener)
  }
}))

vi.mock('../../../ipc/bot-briefing', () => ({
  getBotBriefingService: briefingServiceMock,
  onBotBriefingChanged: (listener: (event: { generatedAt: number; date: string }) => void) => {
    briefingListeners.add(listener)
    return () => briefingListeners.delete(listener)
  }
}))

vi.mock('../../../quota-routing/service', () => ({
  getInstalledAgentQuotaRoutingService: quotaRoutingServiceMock
}))

vi.mock('../../../preflight/agent-detection', () => ({
  detectInstalledAgentsWithShellPathHydration: vi.fn(async () => ['codex', 'claude'])
}))

vi.mock('../../../../shared/bot-dispatch', async (importOriginal) => {
  const actual = await importOriginal<typeof BotDispatchModule>()
  return { ...actual, dispatchBotWorktree: dispatchBotWorktreeMock }
})

import { BOT_METHODS } from './bot'

function method(name: string) {
  const found = eraseRpcMethods(BOT_METHODS).find((candidate) => candidate.name === name)
  if (!found || isStreamingMethod(found)) {
    throw new Error(`Missing ${name} method`)
  }
  return found
}

function streamingMethod(name: string) {
  const found = eraseRpcMethods(BOT_METHODS).find((candidate) => candidate.name === name)
  if (!found || !isStreamingMethod(found)) {
    throw new Error(`Missing streaming ${name} method`)
  }
  return found
}

const BOT_TABS = {
  tabs: [
    { id: 'bot-tab-1', type: 'agent-session', title: 'BOT One', isActive: true },
    { id: 'leaf-tab', type: 'terminal', parentTabId: 'bot-tab-2', title: 'Shell', isActive: false }
  ],
  activeTabId: 'bot-tab-1'
}

function rankedCandidate(
  overrides: Partial<RankedCandidate> & { candidateId: string; agent: string }
): RankedCandidate {
  return {
    profile: 'default',
    poolId: `${overrides.agent}_pool`,
    eligible: true,
    skipReasons: [],
    breakdown: null,
    summary: 'subscription · 80% left',
    ...overrides
  }
}

function routingDecision(
  tier: 'heavy' | 'standard',
  candidates: RankedCandidate[]
): RoutingDecisionSnapshot {
  return {
    schemaVersion: 1,
    decisionId: `dec_${tier}`,
    decidedAt: 1_800_000_000_000,
    mode: 'advisory',
    taskTier: tier,
    requiredCapabilities: [],
    selectedCandidateId: candidates[0]?.candidateId ?? null,
    rankedCandidates: candidates,
    poolSnapshots: {}
  }
}

type BotRuntimeStub = {
  listMobileSessionTabs: ReturnType<typeof vi.fn>
  listRepos: ReturnType<typeof vi.fn>
  getClientSettings: ReturnType<typeof vi.fn>
  getBotWorkspaceDirectories: ReturnType<typeof vi.fn>
  createMobileSessionTerminal: ReturnType<typeof vi.fn>
  closeMobileSessionTab: ReturnType<typeof vi.fn>
  registerSubscriptionCleanup?: ReturnType<typeof vi.fn>
  cleanupSubscription?: ReturnType<typeof vi.fn>
}

function runtimeWithTabs(tabs: unknown = BOT_TABS): BotRuntimeStub {
  return {
    listMobileSessionTabs: vi.fn(async () => tabs),
    listRepos: vi.fn(() => []),
    getClientSettings: vi.fn(() => ({
      defaultTuiAgent: 'codex',
      disabledTuiAgents: []
    })),
    getBotWorkspaceDirectories: vi.fn(async () => ({ botHome: '/h', botCwd: '/h/bot' })),
    createMobileSessionTerminal: vi.fn(async () => ({
      tab: { id: 'leaf-new', parentTabId: 'bot-tab-new', type: 'terminal' }
    })),
    closeMobileSessionTab: vi.fn(async () => {})
  }
}

// oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: bot handlers only read the stubbed runtime surface; other RpcContext fields are unused.
const CTX_BASE = {} as RpcContext

function ctxWithRuntime(runtime: BotRuntimeStub): RpcContext {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the stub only implements the runtime members the bot handlers call.
  return { ...CTX_BASE, runtime: runtime as unknown as RpcContext['runtime'] }
}

beforeEach(() => {
  getAllWindowsMock.mockReset()
  getAllWindowsMock.mockImplementation(() => [{ isDestroyed: () => false, webContents }])
  quotaRoutingServiceMock.mockClear()
  quotaRoutingServiceMock.mockReturnValue(null)
})

describe('bot.context RPC method', () => {
  beforeEach(() => {
    runBotContextActionMock.mockReset()
    runBotContextActionMock.mockResolvedValue({ current: null })
  })

  it('rejects a tabId outside the BOT workspace', async () => {
    const ctx = ctxWithRuntime(runtimeWithTabs())
    await expect(
      method('bot.context').handler(
        { tabId: 'other-tab', action: { kind: 'status' } },
        ctx
      )
    ).rejects.toThrow('does not belong to the BOT workspace')
    expect(runBotContextActionMock).not.toHaveBeenCalled()
  })

  it('runs the action for a known agent-session tab and a terminal parent tab', async () => {
    const ctx = ctxWithRuntime(runtimeWithTabs())
    await method('bot.context').handler(
      { tabId: 'bot-tab-1', action: { kind: 'status' } },
      ctx
    )
    await method('bot.context').handler(
      { tabId: 'bot-tab-2', action: { kind: 'bind', taskId: '20261230-x-a1b2c3d4' } },
      ctx
    )
    expect(runBotContextActionMock).toHaveBeenNthCalledWith(1, 'bot-tab-1', { kind: 'status' })
    expect(runBotContextActionMock).toHaveBeenNthCalledWith(2, 'bot-tab-2', {
      kind: 'bind',
      taskId: '20261230-x-a1b2c3d4'
    })
  })

  it('exempts the pseudo tab id for non-mutating global reads only', async () => {
    const ctx = ctxWithRuntime(runtimeWithTabs({ tabs: [] }))
    await method('bot.context').handler({ tabId: 'new', action: { kind: 'cold' } }, ctx)
    expect(runBotContextActionMock).toHaveBeenCalledWith('new', { kind: 'cold' })
    await expect(
      method('bot.context').handler(
        { tabId: 'new', action: { kind: 'create', title: 'x' } },
        ctx
      )
    ).rejects.toThrow('does not belong to the BOT workspace')
  })
})

describe('bot.tab.create RPC method', () => {
  beforeEach(() => {
    sendMock.mockReset()
    ipcListeners.clear()
  })

  it('asks the renderer for a clean tab and returns its id', async () => {
    sendMock.mockImplementation((_channel: string, payload: { requestId: string }) => {
      ipcListeners.get('bot:tabCreateReply')?.(
        { sender: webContents },
        { requestId: payload.requestId, tabId: 'bot-tab-new' }
      )
    })
    const ctx = ctxWithRuntime(runtimeWithTabs())
    const result = await method('bot.tab.create').handler(
      { tabId: 'bot-tab-1', prompt: 'New topic' },
      ctx
    )
    expect(result).toEqual({ tabId: 'bot-tab-new' })
    expect(sendMock).toHaveBeenCalledWith('bot:requestTabCreate', {
      requestId: expect.any(String),
      prompt: 'New topic'
    })
  })

  it('surfaces the renderer error', async () => {
    sendMock.mockImplementation((_channel: string, payload: { requestId: string }) => {
      ipcListeners.get('bot:tabCreateReply')?.(
        { sender: webContents },
        { requestId: payload.requestId, error: 'no agent' }
      )
    })
    const ctx = ctxWithRuntime(runtimeWithTabs())
    await expect(
      method('bot.tab.create').handler({ tabId: 'bot-tab-1' }, ctx)
    ).rejects.toThrow('no agent')
  })

  it('creates through the runtime when no renderer window exists', async () => {
    getAllWindowsMock.mockReturnValue([])
    const runtime = runtimeWithTabs({ tabs: [] })
    const ctx = ctxWithRuntime(runtime)
    const result = await method('bot.tab.create').handler(
      { prompt: 'Hi', agent: 'codex' },
      ctx
    )
    expect(result).toEqual({ tabId: 'bot-tab-new' })
    expect(runtime.createMobileSessionTerminal).toHaveBeenCalledWith(
      'id:__orca_bot__',
      expect.objectContaining({ agent: 'codex', agentPrompt: 'Hi', cwd: '/h/bot' })
    )
  })
})

describe('bot tab lifecycle RPC methods', () => {
  beforeEach(() => {
    sendMock.mockReset()
    ipcListeners.clear()
  })

  it('rejects restart for a tab outside the BOT workspace', async () => {
    const ctx = ctxWithRuntime(runtimeWithTabs())
    await expect(
      method('bot.tab.restart').handler({ tabId: 'other-tab' }, ctx)
    ).rejects.toThrow('does not belong to the BOT workspace')
    expect(sendMock).not.toHaveBeenCalled()
  })

  it('relays restart/relay/close requests to the renderer and maps replies', async () => {
    sendMock.mockImplementation((_channel: string, payload: { requestId: string }) => {
      const channel: unknown = sendMock.mock.calls.at(-1)?.[0]
      const replyChannel =
        channel === 'bot:requestTabRestart'
          ? 'bot:tabRestartReply'
          : channel === 'bot:requestTabRelay'
            ? 'bot:tabRelayReply'
            : 'bot:tabCloseReply'
      ipcListeners.get(replyChannel)?.(
        { sender: webContents },
        { requestId: payload.requestId, status: 'ok', tabId: 'bot-tab-9' }
      )
    })
    const ctx = ctxWithRuntime(runtimeWithTabs())
    await expect(
      method('bot.tab.restart').handler({ tabId: 'bot-tab-1' }, ctx)
    ).resolves.toEqual({ status: 'ok', tabId: 'bot-tab-9' })
    await expect(
      method('bot.tab.relay').handler({ tabId: 'bot-tab-1', closeSource: true }, ctx)
    ).resolves.toEqual({ status: 'ok', tabId: 'bot-tab-9' })
    await expect(
      method('bot.tab.close').handler({ tabId: 'bot-tab-1' }, ctx)
    ).resolves.toEqual({ status: 'ok', tabId: 'bot-tab-9' })
    expect(sendMock).toHaveBeenCalledWith(
      'bot:requestTabRelay',
      expect.objectContaining({ tabId: 'bot-tab-1', closeSource: true })
    )
  })

  it('fails restart with host-renderer-unavailable; close falls back to the headless path', async () => {
    getAllWindowsMock.mockReturnValue([])
    runBotContextActionMock.mockReset()
    runBotContextActionMock.mockRejectedValue(new Error('no context'))
    const runtime = runtimeWithTabs()
    const ctx = ctxWithRuntime(runtime)
    await expect(
      method('bot.tab.restart').handler({ tabId: 'bot-tab-1' }, ctx)
    ).rejects.toThrow('host-renderer-unavailable')
    await expect(
      method('bot.tab.close').handler({ tabId: 'bot-tab-1' }, ctx)
    ).resolves.toEqual({ status: 'ok', tabId: 'bot-tab-1' })
    expect(runtime.closeMobileSessionTab).toHaveBeenCalledWith('id:__orca_bot__', 'bot-tab-1')
  })
})

describe('bot.status RPC method', () => {
  it('returns per-tab summaries with bound tasks', async () => {
    runBotContextActionMock.mockImplementation(async (tabId: string) =>
      tabId === 'bot-tab-2'
        ? { current: { taskId: '20261230-x-a1b2c3d4', title: 'Bound', status: 'active' } }
        : { current: null }
    )
    const ctx = ctxWithRuntime(runtimeWithTabs())
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: bot.status returns BotStatusResult; the erased handler types it as unknown.
    const result = (await method('bot.status').handler(undefined, ctx)) as {
      activeTabId: string | null
      tabs: { tabId: string; task: { title: string } | null }[]
    }
    expect(result.activeTabId).toBe('bot-tab-1')
    expect(result.tabs).toHaveLength(2)
    expect(result.tabs[1]?.task?.title).toBe('Bound')
  })
})

describe('bot.agents RPC method', () => {
  it('returns the heavy recommendation without querying standard', async () => {
    const heavy = routingDecision('heavy', [
      rankedCandidate({
        candidateId: 'codex:deep',
        agent: 'codex',
        modelId: 'gpt-5.3-codex'
      })
    ])
    const standard = routingDecision('standard', [
      rankedCandidate({ candidateId: 'claude:pro', agent: 'claude', modelId: 'claude-opus' })
    ])
    const recommend = vi.fn(async (options?: { taskTier?: string }) =>
      options?.taskTier === 'heavy' ? heavy : standard
    )
    quotaRoutingServiceMock.mockReturnValue({ recommend })

    const ctx = ctxWithRuntime(runtimeWithTabs())
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: bot.agents returns BotAgentsResult; the erased handler types it as unknown.
    const result = (await method('bot.agents').handler(undefined, ctx)) as BotAgentsResult

    expect(result.recommended).toEqual({
      tier: 'heavy',
      agent: 'codex',
      model: 'gpt-5.3-codex'
    })
    expect(result.degradedReason).toBeNull()
    expect(recommend).toHaveBeenCalledTimes(1)
    expect(recommend).toHaveBeenCalledWith({ taskTier: 'heavy', mode: 'advisory' })
  })

  it('returns no recommendation when heavy has no eligible candidate', async () => {
    const heavy = routingDecision('heavy', [
      rankedCandidate({
        candidateId: 'codex:cold',
        agent: 'codex',
        eligible: false,
        skipReasons: ['pool_cooldown']
      })
    ])
    const standard = routingDecision('standard', [
      rankedCandidate({ candidateId: 'claude:pro', agent: 'claude', modelId: 'claude-opus' })
    ])
    const recommend = vi.fn(async (options?: { taskTier?: string }) =>
      options?.taskTier === 'heavy' ? heavy : standard
    )
    quotaRoutingServiceMock.mockReturnValue({ recommend })

    const ctx = ctxWithRuntime(runtimeWithTabs())
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: bot.agents returns BotAgentsResult; the erased handler types it as unknown.
    const result = (await method('bot.agents').handler(undefined, ctx)) as BotAgentsResult

    expect(result.recommended).toBeNull()
    expect(result.degradedReason).toBe('no-eligible-candidate')
    expect(recommend).toHaveBeenCalledTimes(1)
    expect(recommend).toHaveBeenCalledWith({ taskTier: 'heavy', mode: 'advisory' })
  })
})

describe('bot.workspace / bot.briefing RPC methods', () => {
  it('returns host workspace directories', async () => {
    const runtime = runtimeWithTabs()
    const ctx = ctxWithRuntime(runtime)
    await expect(method('bot.workspace').handler({}, ctx)).resolves.toEqual({
      botHome: '/h',
      botCwd: '/h/bot'
    })
    expect(runtime.getBotWorkspaceDirectories).toHaveBeenCalled()
  })

  it('returns null briefing when no service is installed and refresh fails', async () => {
    briefingServiceMock.mockReturnValue(null)
    const ctx = ctxWithRuntime(runtimeWithTabs())
    await expect(method('bot.briefing.get').handler(undefined, ctx)).resolves.toBeNull()
    await expect(method('bot.briefing.refresh').handler(undefined, ctx)).rejects.toThrow(
      'bot briefing service unavailable'
    )
  })
})

describe('bot.proposal.confirm RPC method', () => {
  beforeEach(() => {
    runBotContextActionMock.mockReset()
    runBotContextActionMock.mockResolvedValue({ current: { taskId: 't' } })
    dispatchBotWorktreeMock.mockReset()
  })

  it('save-task runs a bot context create on the host', async () => {
    const ctx = ctxWithRuntime(runtimeWithTabs())
    const result = await method('bot.proposal.confirm').handler(
      {
        tabId: 'bot-tab-1',
        proposal: { kind: 'save-task', title: 'Follow up', goal: 'do it' }
      },
      ctx
    )
    expect(runBotContextActionMock).toHaveBeenCalledWith('bot-tab-1', {
      kind: 'create',
      title: 'Follow up',
      goal: 'do it'
    })
    expect(result).toEqual({ kind: 'save-task', context: { current: { taskId: 't' } } })
  })

  it('save-task rejects a tabId outside the BOT workspace before touching context', async () => {
    const ctx = ctxWithRuntime(runtimeWithTabs())
    await expect(
      method('bot.proposal.confirm').handler(
        {
          tabId: 'not-a-bot-tab',
          proposal: { kind: 'save-task', title: 'Follow up', goal: 'do it' }
        },
        ctx
      )
    ).rejects.toThrow('tabId does not belong to the BOT workspace')
    expect(runBotContextActionMock).not.toHaveBeenCalled()
  })

  it('save-task resolves a terminal leaf tabId to its canonical parent', async () => {
    const ctx = ctxWithRuntime(runtimeWithTabs())
    await method('bot.proposal.confirm').handler(
      {
        tabId: 'leaf-tab',
        proposal: { kind: 'save-task', title: 'Follow up', goal: 'do it' }
      },
      ctx
    )
    expect(runBotContextActionMock).toHaveBeenCalledWith('bot-tab-2', {
      kind: 'create',
      title: 'Follow up',
      goal: 'do it'
    })
  })

  it('new-tab creates a BOT tab through the shared create path', async () => {
    sendMock.mockImplementation((_channel: string, payload: { requestId: string }) => {
      ipcListeners.get('bot:tabCreateReply')?.(
        { sender: webContents },
        { requestId: payload.requestId, tabId: 'bot-tab-new' }
      )
    })
    const ctx = ctxWithRuntime(runtimeWithTabs())
    const result = await method('bot.proposal.confirm').handler(
      { tabId: 'bot-tab-1', proposal: { kind: 'new-tab', topic: 'Fresh topic' } },
      ctx
    )
    expect(result).toEqual({ kind: 'new-tab', tabId: 'bot-tab-new' })
    expect(sendMock).toHaveBeenCalledWith(
      'bot:requestTabCreate',
      expect.objectContaining({ prompt: 'Fresh topic' })
    )
  })

  it('dispatch-worktree resolves the repo and delegates to dispatchBotWorktree', async () => {
    dispatchBotWorktreeMock.mockResolvedValue({ worktreeId: 'wt-1' })
    const runtime = runtimeWithTabs()
    runtime.listRepos.mockReturnValue([
      {
        id: 'repo-1',
        path: '/repos/one',
        displayName: 'one',
        badgeColor: '#fff',
        addedAt: 0,
        kind: 'git'
      }
    ])
    const ctx = ctxWithRuntime(runtime)
    const proposal = {
      kind: 'dispatch-worktree',
      repo: 'one',
      issue: '#42',
      brief: 'Fix the thing'
    }
    const result = await method('bot.proposal.confirm').handler(
      { tabId: 'bot-tab-1', proposal },
      ctx
    )
    expect(dispatchBotWorktreeMock).toHaveBeenCalledWith(
      proposal,
      expect.objectContaining({ agent: 'codex', link: true }),
      expect.objectContaining({ repo: expect.objectContaining({ id: 'repo-1' }) })
    )
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the third dispatchBotWorktree argument is the ports object bot.ts builds; the mock records it untyped.
    const ports = dispatchBotWorktreeMock.mock.calls[0]?.[2] as {
      context: (action: unknown) => Promise<unknown>
      launch: (params: unknown) => Promise<unknown>
    }
    await ports.context({ kind: 'status' })
    expect(runBotContextActionMock).toHaveBeenCalledWith('bot-tab-1', { kind: 'status' })
    expect(result).toEqual({ kind: 'dispatch-worktree', result: { worktreeId: 'wt-1' } })
  })

  it('rejects dispatch for an unknown repository', async () => {
    const ctx = ctxWithRuntime(runtimeWithTabs())
    await expect(
      method('bot.proposal.confirm').handler(
        {
          tabId: 'bot-tab-1',
          proposal: { kind: 'dispatch-worktree', repo: 'missing', brief: 'x' }
        },
        ctx
      )
    ).rejects.toThrow('Unknown or non-dispatchable repository')
    expect(dispatchBotWorktreeMock).not.toHaveBeenCalled()
  })
})

describe('bot.events.subscribe streaming method', () => {
  it('emits bot context and briefing changes until release', async () => {
    const emitted: unknown[] = []
    const runtime = {
      ...runtimeWithTabs(),
      registerSubscriptionCleanup: vi.fn(),
      cleanupSubscription: vi.fn()
    }
    const done = streamingMethod('bot.events.subscribe').handler(
      undefined,
      { ...ctxWithRuntime(runtime), connectionId: 'c1', requestId: 'r1' },
      (frame: unknown) => emitted.push(frame)
    )
    await done
    for (const listener of contextListeners) {
      listener('bot-tab-1')
    }
    for (const listener of briefingListeners) {
      listener({ generatedAt: 1, date: '2026-01-01' })
    }
    expect(emitted).toEqual([
      { type: 'bot-context-changed', tabId: 'bot-tab-1' },
      { type: 'bot-briefing-changed', generatedAt: 1, date: '2026-01-01' }
    ])
    contextListeners.clear()
    briefingListeners.clear()
  })
})
