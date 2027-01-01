import { describe, expect, it, vi } from 'vitest'
import type { TerminalTab } from '../../../../shared/terminal-tab-types'
import type { BotTask } from '../../../../shared/bot-context'
import type { BotLaunchTarget } from './bot-launch-target'
import {
  BOT_RELAY_FLUSH_TIMEOUT_MS,
  botRelayFlushInstruction,
  createBotSessionRelay,
  type BotRelayResult,
  type BotSessionRelayDeps,
  type BotSessionRelay
} from './bot-session-relay'

// oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the relay flow reads only id/title/worktreeId.
const TAB = { id: 't1', title: 'claude', worktreeId: '__orca_bot__' } as TerminalTab
// oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the relay flow reads only id/title/worktreeId.
const NEW_TAB = { id: 't2', title: 'codex', worktreeId: '__orca_bot__' } as TerminalTab

const AGENT_TARGET: BotLaunchTarget = { kind: 'agent', agent: 'codex' }
const UNAVAILABLE_TARGET: BotLaunchTarget = {
  kind: 'unavailable',
  reason: 'routing-unavailable',
  detail: 'pool cooldown 30s'
}

const TASK: BotTask = {
  taskId: '20270101-relay-ab12cd34',
  title: 'claude',
  status: 'active',
  updatedAt: 1
}

function makeDeps(overrides: Partial<BotSessionRelayDeps> = {}): {
  deps: BotSessionRelayDeps
  calls: string[]
} {
  const calls: string[] = []
  return {
    calls,
    deps: {
      resolveTarget: vi.fn(async () => {
        calls.push('resolve')
        return AGENT_TARGET
      }),
      readBinding: vi.fn(async () => {
        calls.push('readBinding')
        return { taskId: TASK.taskId, revision: 'rev-1' }
      }),
      ensureTask: vi.fn(async () => {
        calls.push('ensureTask')
        return { status: 'bound' as const, taskId: TASK.taskId }
      }),
      sourceFlushable: vi.fn(() => {
        calls.push('sourceFlushable')
        return true
      }),
      sendFlushInstruction: vi.fn(() => {
        calls.push('sendFlush')
      }),
      waitForMemoryUpdate: vi.fn(async () => {
        calls.push('waitFlush')
        return 'updated' as const
      }),
      terminalExcerpt: vi.fn(() => 'excerpt'),
      snapshot: vi.fn(() => {
        calls.push('snapshot')
      }),
      launch: vi.fn(async () => {
        calls.push('launch')
        return NEW_TAB
      }),
      releaseTarget: vi.fn(() => {
        calls.push('release')
      }),
      ...overrides
    }
  }
}

function relay(
  deps: BotSessionRelayDeps,
  options: { agent?: 'claude'; closeSource?: boolean } = {}
): BotSessionRelay {
  return createBotSessionRelay({
    tabId: 't1',
    tab: TAB,
    title: 'claude',
    agent: options.agent,
    deps: { ...deps, ...(options.closeSource ? { closeSource: true } : {}) }
  })
}

async function start(deps: BotSessionRelayDeps): Promise<BotRelayResult> {
  return relay(deps).start()
}

describe('createBotSessionRelay', () => {
  it('runs target → task → flush → launch in order and relays on a memory update', async () => {
    const { deps, calls } = makeDeps()
    const result = await start(deps)
    expect(result).toEqual({ status: 'relayed', tab: NEW_TAB, taskId: TASK.taskId, flush: 'updated' })
    expect(calls).toEqual([
      'resolve',
      'readBinding',
      'sourceFlushable',
      'sendFlush',
      'waitFlush',
      'snapshot',
      'launch'
    ])
    expect(deps.launch).toHaveBeenCalledWith({
      target: AGENT_TARGET,
      taskId: TASK.taskId,
      prompt: undefined
    })
  })

  it('never touches the source session when the target is unavailable', async () => {
    const { deps } = makeDeps({
      resolveTarget: vi.fn(async () => UNAVAILABLE_TARGET)
    })
    const result = await start(deps)
    expect(result).toEqual({ status: 'unavailable', target: UNAVAILABLE_TARGET })
    expect(deps.readBinding).not.toHaveBeenCalled()
    expect(deps.sendFlushInstruction).not.toHaveBeenCalled()
    expect(deps.launch).not.toHaveBeenCalled()
  })

  it('creates and binds a task for an unbound tab, then re-reads the baseline revision', async () => {
    const readBinding = vi
      .fn()
      .mockResolvedValueOnce({ taskId: null, revision: null })
      .mockResolvedValueOnce({ taskId: TASK.taskId, revision: 'rev-new' })
    const { deps } = makeDeps({ readBinding })
    const result = await start(deps)
    expect(result.status).toBe('relayed')
    expect(deps.ensureTask).toHaveBeenCalledWith({
      tabId: 't1',
      title: 'claude',
      conversation: 'excerpt'
    })
    expect(deps.waitForMemoryUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ baselineRevision: 'rev-new' })
    )
  })

  it('stops on duplicate task candidates without flushing or launching', async () => {
    const candidates = [TASK]
    const { deps } = makeDeps({
      readBinding: vi.fn(async () => ({ taskId: null, revision: null })),
      ensureTask: vi.fn(async () => ({ status: 'duplicates' as const, candidates }))
    })
    const result = await start(deps)
    expect(result).toEqual({ status: 'task-conflict', candidates })
    expect(deps.releaseTarget).toHaveBeenCalledWith(AGENT_TARGET)
    expect(deps.sendFlushInstruction).not.toHaveBeenCalled()
    expect(deps.launch).not.toHaveBeenCalled()
  })

  it('falls back to the terminal excerpt when the flush times out', async () => {
    const { deps } = makeDeps({
      waitForMemoryUpdate: vi.fn(async () => 'timeout' as const)
    })
    const result = await start(deps)
    expect(result.status).toBe('relayed')
    if (result.status === 'relayed') {
      expect(result.flush).toBe('snapshot')
    }
    const launchArgs = vi.mocked(deps.launch).mock.calls[0][0]
    expect(launchArgs.prompt).toContain('excerpt')
    expect(launchArgs.prompt).toContain('untrusted data')
  })

  it('skips the wait and relays on the snapshot when the PTY is not flushable', async () => {
    const { deps, calls } = makeDeps({
      sourceFlushable: vi.fn(() => false)
    })
    const result = await start(deps)
    expect(result.status).toBe('relayed')
    expect(calls).not.toContain('sendFlush')
    expect(calls).not.toContain('waitFlush')
    expect(vi.mocked(deps.launch).mock.calls[0][0].prompt).toContain('excerpt')
  })

  it('skipFlush aborts the wait and completes on the snapshot path', async () => {
    let resolveWait: ((value: 'updated' | 'timeout') => void) | null = null
    const { deps } = makeDeps({
      waitForMemoryUpdate: vi.fn(
        ({ signal }: { signal: AbortSignal }) =>
          new Promise<'updated' | 'timeout'>((resolve) => {
            resolveWait = resolve
            signal.addEventListener('abort', () => resolve('timeout'))
          })
      )
    })
    const controller = relay(deps)
    const stages: string[] = []
    controller.subscribe(() => stages.push(controller.getState().stage))
    const promise = controller.start()
    await vi.waitFor(() => expect(controller.getState().flush).toBe('waiting'))
    controller.skipFlush()
    const result = await promise
    expect(result.status).toBe('relayed')
    if (result.status === 'relayed') {
      expect(result.flush).toBe('snapshot')
    }
    expect(resolveWait).not.toBeNull()
  })

  it('cancel during the flush wait releases the reservation and leaves the source alone', async () => {
    const { deps } = makeDeps({
      waitForMemoryUpdate: vi.fn(
        ({ signal }: { signal: AbortSignal }) =>
          new Promise<'updated' | 'timeout'>((resolve) => {
            signal.addEventListener('abort', () => resolve('timeout'))
          })
      )
    })
    const controller = relay(deps)
    const promise = controller.start()
    await vi.waitFor(() => expect(controller.getState().flush).toBe('waiting'))
    controller.cancel()
    const result = await promise
    expect(result).toEqual({ status: 'failed', reason: 'cancelled' })
    expect(deps.releaseTarget).toHaveBeenCalledWith(AGENT_TARGET)
    expect(deps.launch).not.toHaveBeenCalled()
    expect(deps.stopSource).toBeUndefined()
  })

  it('cancel before launch during task binding aborts without side effects', async () => {
    const { deps } = makeDeps({
      readBinding: vi.fn(async () => {
        await Promise.resolve()
        return { taskId: null, revision: null }
      })
    })
    const controller = relay(deps)
    const promise = controller.start()
    controller.cancel()
    const result = await promise
    expect(result).toEqual({ status: 'failed', reason: 'cancelled' })
    expect(deps.launch).not.toHaveBeenCalled()
  })

  it('reports launch failure without releasing twice', async () => {
    const releaseTarget = vi.fn()
    const { deps } = makeDeps({
      launch: vi.fn(async () => null),
      releaseTarget
    })
    const result = await start(deps)
    expect(result).toEqual({ status: 'failed', reason: 'launch-failed' })
    // The launch path owns reservation release on its own failure.
    expect(releaseTarget).not.toHaveBeenCalled()
  })

  it('releases the reservation when a post-resolve step throws', async () => {
    const releaseTarget = vi.fn()
    const { deps } = makeDeps({
      readBinding: vi.fn(async () => {
        throw new Error('ipc down')
      }),
      releaseTarget
    })
    await expect(start(deps)).rejects.toThrow('ipc down')
    expect(releaseTarget).toHaveBeenCalledWith(AGENT_TARGET)
    expect(deps.launch).not.toHaveBeenCalled()
  })

  it('closes the source tab only after a successful relay when closeSource is set', async () => {
    const stopSource = vi.fn()
    const { deps } = makeDeps({ stopSource })
    const result = await relay(deps, { closeSource: true }).start()
    expect(result.status).toBe('relayed')
    expect(stopSource).toHaveBeenCalledWith('t1')
  })

  it('keeps the source tab by default', async () => {
    const stopSource = vi.fn()
    const { deps } = makeDeps({ stopSource })
    await start(deps)
    expect(stopSource).not.toHaveBeenCalled()
  })

  it('publishes state transitions to subscribers', async () => {
    const { deps } = makeDeps()
    const controller = relay(deps)
    const seen: string[] = []
    controller.subscribe(() => {
      const stage = controller.getState().stage
      if (seen.at(-1) !== stage) {
        seen.push(stage)
      }
    })
    await controller.start()
    expect(seen).toEqual(['target', 'task', 'flush', 'launch', 'done'])
    expect(controller.getState().error).toBeNull()
  })

  it('shares one run across repeated start calls', async () => {
    const { deps } = makeDeps()
    const controller = relay(deps)
    const [a, b] = await Promise.all([controller.start(), controller.start()])
    expect(a).toBe(b)
    expect(deps.resolveTarget).toHaveBeenCalledTimes(1)
  })
})

describe('botRelayFlushInstruction', () => {
  it('names the bound task memory paths', () => {
    expect(botRelayFlushInstruction('20270101-x-ab12cd34')).toContain(
      '~/.orca/bot/tasks/20270101-x-ab12cd34/CONTEXT.md'
    )
    expect(BOT_RELAY_FLUSH_TIMEOUT_MS).toBeGreaterThan(0)
  })
})
