import { afterEach, describe, expect, it, vi } from 'vitest'
import { OrcaRuntimeService } from './orca-runtime'
import { AGENT_PROMPT_STALLED_ERROR } from './agent-prompt-submission-verification'
import type { RuntimeTerminalSend, RuntimeTerminalWait } from '../../shared/runtime-types'

class FollowupRuntime extends OrcaRuntimeService {
  processActive = true

  get runtimeIdForTest(): string {
    return this.runtimeId
  }

  protected override async isStartupFollowupProcessActive(): Promise<boolean> {
    return this.processActive
  }

  deliver(handle: string, prompt: string): void {
    this.sendStartupFollowupWhenReady(handle, { expectedProcess: 'devin', prompt })
  }
}

function waitResult(handle: string, satisfied: boolean): RuntimeTerminalWait {
  return {
    handle,
    condition: 'tui-idle',
    satisfied,
    status: 'running',
    exitCode: null,
    ...(satisfied ? {} : { blockedReason: 'agent-trust-workspace' as const })
  }
}

function sendResult(handle: string): RuntimeTerminalSend {
  return { handle, accepted: true, bytesWritten: 10 }
}

async function deliveryRecord(runtime: FollowupRuntime, handle = 'handle-1') {
  return vi.waitFor(() => {
    const record = runtime.getStartupFollowupDelivery(handle)
    expect(record).not.toBeNull()
    expect(record?.finishedAt).not.toBeNull()
    return record!
  })
}

describe('worktree startup follow-up prompt delivery', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it.each([
    ['unbound', 'original'],
    ['removed', 'original'],
    ['replaced', 'replacement'],
    ['reused handle', 'replacement'],
    ['exited', null]
  ] as const)(
    'keeps startup delivery scoped to the spawned PTY across a renderer gap (%s)',
    async (transition, incarnation) => {
      const runtime = new FollowupRuntime()
      const ptyId = 'pty-agent'
      const worktreeId = 'repo::/worktree'
      const tabId = 'tab-agent'
      const leafId = '11111111-1111-4111-8111-111111111111'
      const register = (incarnationId: string, terminalHandle?: string) =>
        runtime.registerPty(ptyId, worktreeId, null, {
          tabId,
          leafId,
          incarnationId,
          terminalHandle
        })
      const publish = (binding: string | null) =>
        runtime.syncWindowGraph(1, {
          tabs: [{ tabId, worktreeId, title: 'Terminal', activeLeafId: leafId, layout: null }],
          leaves: [{ tabId, worktreeId, leafId, paneRuntimeId: 1, ptyId: binding }]
        })
      const handle = runtime.preAllocateHandleForPty(ptyId)
      register('original')
      runtime.attachWindow(1)
      if (transition !== 'removed') {
        publish(ptyId)
      }
      const send = vi
        .spyOn(runtime, 'sendTerminalAgentPrompt')
        .mockResolvedValue(sendResult(handle))
      runtime.deliver(handle, 'do the task')

      if (transition === 'removed') {
        // This wait began on the spawn handle before the renderer first adopted it.
        publish(ptyId)
        runtime.syncWindowGraph(1, { tabs: [], leaves: [] })
      } else {
        publish(null)
      }
      if (!incarnation) {
        await runtime.onPtyExit(ptyId, 0, 'original')
      } else {
        register(incarnation, transition === 'reused handle' ? handle : undefined)
        publish(ptyId)
        runtime.onPtyData(ptyId, '\x1b]0;Devin ready\x07', Date.now())
      }

      const record = await deliveryRecord(runtime, handle)
      expect(record.waits).toHaveLength(1)
      if (incarnation !== 'original') {
        expect(record.outcome).toBe('terminal_handle_stale')
        expect(send).not.toHaveBeenCalled()
      } else {
        expect(record.outcome).toBe('input_accepted')
        expect(record).toMatchObject({ ptyId, processIncarnation: 'original' })
        expect(send).toHaveBeenCalledOnce()
        expect(send).toHaveBeenCalledWith(handle, 'do the task', expect.anything())
      }
    }
  )

  it('waits for the agent composer, then sends through the agent-prompt writer', async () => {
    const runtime = new FollowupRuntime()
    const waitForTerminal = vi
      .spyOn(runtime, 'waitForTerminal')
      .mockResolvedValue(waitResult('handle-1', true))
    const sendTerminalAgentPrompt = vi
      .spyOn(runtime, 'sendTerminalAgentPrompt')
      .mockResolvedValue(sendResult('handle-1'))
    vi.spyOn(console, 'info').mockImplementation(() => {})

    runtime.deliver('handle-1', 'do the task')
    await vi.waitFor(() => expect(sendTerminalAgentPrompt).toHaveBeenCalledOnce())

    expect(waitForTerminal).toHaveBeenCalledWith('handle-1', {
      condition: 'tui-idle',
      timeoutMs: 60_000
    })
    expect(sendTerminalAgentPrompt).toHaveBeenCalledWith(
      'handle-1',
      'do the task',
      expect.objectContaining({
        inputKind: 'launch',
        acceptQueued: true,
        observationTimeoutMs: 0
      })
    )
  })

  it('does not write the prompt when the composer never became ready', async () => {
    const runtime = new FollowupRuntime()
    vi.spyOn(runtime, 'waitForTerminal').mockResolvedValue(waitResult('handle-1', false))
    const sendTerminalAgentPrompt = vi
      .spyOn(runtime, 'sendTerminalAgentPrompt')
      .mockResolvedValue(sendResult('handle-1'))
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    runtime.deliver('handle-1', 'do the task')
    const record = await deliveryRecord(runtime)

    expect(sendTerminalAgentPrompt).not.toHaveBeenCalled()
    expect(record.outcome).toBe('readiness_blocked')
    expect(record.waits).toHaveLength(1)
    expect(record.waits[0].result).toBe('blocked')
    expect(record.waits[0].blockedReason).toBe('agent-trust-workspace')
    expect(record.turnObserved).toBe(false)
  })

  it('treats a stalled submission as delivered instead of resending', async () => {
    const runtime = new FollowupRuntime()
    vi.spyOn(runtime, 'waitForTerminal').mockResolvedValue(waitResult('handle-1', true))
    vi.spyOn(runtime, 'sendTerminalAgentPrompt').mockRejectedValue(
      new Error(AGENT_PROMPT_STALLED_ERROR)
    )
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    runtime.deliver('handle-1', 'do the task')
    const record = await deliveryRecord(runtime)

    // The stall verdict is raised after the write, so it counts as delivered:
    // no warning, and nothing resends the prompt into a live TUI.
    expect(warn).not.toHaveBeenCalled()
    expect(record.outcome).toBe('accepted_turn_unobserved')
    expect(record.write?.result).toBe('stalled')
    expect(record.turnObserved).toBe(false)
  })

  it('retries the readiness wait once after a timeout, then delivers once', async () => {
    const runtime = new FollowupRuntime()
    const waitForTerminal = vi
      .spyOn(runtime, 'waitForTerminal')
      .mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValue(waitResult('handle-1', true))
    const sendTerminalAgentPrompt = vi
      .spyOn(runtime, 'sendTerminalAgentPrompt')
      .mockResolvedValue(sendResult('handle-1'))
    vi.spyOn(console, 'info').mockImplementation(() => {})

    runtime.deliver('handle-1', 'do the task')
    const record = await deliveryRecord(runtime)

    expect(waitForTerminal).toHaveBeenCalledTimes(2)
    expect(sendTerminalAgentPrompt).toHaveBeenCalledOnce()
    expect(record.outcome).toBe('input_accepted')
    expect(record.waits.map((wait) => wait.result)).toEqual(['timeout', 'satisfied'])
  })

  it('reports readiness_timeout when both wait attempts time out, without writing', async () => {
    const runtime = new FollowupRuntime()
    const waitForTerminal = vi
      .spyOn(runtime, 'waitForTerminal')
      .mockRejectedValue(new Error('timeout'))
    const sendTerminalAgentPrompt = vi.spyOn(runtime, 'sendTerminalAgentPrompt')
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    runtime.deliver('handle-1', 'do the task')
    const record = await deliveryRecord(runtime)

    expect(waitForTerminal).toHaveBeenCalledTimes(2)
    expect(sendTerminalAgentPrompt).not.toHaveBeenCalled()
    expect(record.outcome).toBe('readiness_timeout')
    expect(record.write).toBeNull()
  })

  it('does not retry when the launched agent no longer owns the terminal after a timeout', async () => {
    const runtime = new FollowupRuntime()
    const waitForTerminal = vi.spyOn(runtime, 'waitForTerminal').mockImplementation(async () => {
      runtime.processActive = false
      throw new Error('timeout')
    })
    const sendTerminalAgentPrompt = vi.spyOn(runtime, 'sendTerminalAgentPrompt')
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    runtime.deliver('handle-1', 'do the task')
    const record = await deliveryRecord(runtime)

    expect(waitForTerminal).toHaveBeenCalledOnce()
    expect(sendTerminalAgentPrompt).not.toHaveBeenCalled()
    expect(record.outcome).toBe('terminal_handle_stale')
  })

  it('does not write when the launched agent no longer owns the terminal after readiness', async () => {
    const runtime = new FollowupRuntime()
    vi.spyOn(runtime, 'waitForTerminal').mockResolvedValue(waitResult('handle-1', true))
    const sendTerminalAgentPrompt = vi.spyOn(runtime, 'sendTerminalAgentPrompt')
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    runtime.processActive = false

    runtime.deliver('handle-1', 'do the task')
    const record = await deliveryRecord(runtime)

    expect(sendTerminalAgentPrompt).not.toHaveBeenCalled()
    expect(record.outcome).toBe('terminal_handle_stale')
  })

  it('does not retry a stale handle and reports terminal_handle_stale', async () => {
    const runtime = new FollowupRuntime()
    const waitForTerminal = vi
      .spyOn(runtime, 'waitForTerminal')
      .mockRejectedValue(new Error('terminal_handle_stale'))
    const sendTerminalAgentPrompt = vi.spyOn(runtime, 'sendTerminalAgentPrompt')
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    runtime.deliver('handle-1', 'do the task')
    const record = await deliveryRecord(runtime)

    expect(waitForTerminal).toHaveBeenCalledOnce()
    expect(sendTerminalAgentPrompt).not.toHaveBeenCalled()
    expect(record.outcome).toBe('terminal_handle_stale')
  })

  it('distinguishes a rejected write from an ambiguous one', async () => {
    const runtime = new FollowupRuntime()
    vi.spyOn(runtime, 'waitForTerminal').mockResolvedValue(waitResult('handle-1', true))
    const sendTerminalAgentPrompt = vi
      .spyOn(runtime, 'sendTerminalAgentPrompt')
      .mockRejectedValue(new Error('terminal_not_writable'))
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    runtime.deliver('handle-1', 'do the task')
    const rejected = await deliveryRecord(runtime)
    expect(rejected.outcome).toBe('write_rejected')
    expect(rejected.write?.result).toBe('rejected')

    sendTerminalAgentPrompt.mockRejectedValue(new Error('socket_reset'))
    runtime.deliver('handle-1', 'do the task again')
    const unknown = await deliveryRecord(runtime)
    expect(unknown.outcome).toBe('write_outcome_unknown')
    expect(unknown.write?.result).toBe('unknown')
    // Each delivery keeps its own correlation id; the write requestId matches it.
    expect(unknown.deliveryId).not.toBe(rejected.deliveryId)
    expect(sendTerminalAgentPrompt).toHaveBeenLastCalledWith(
      'handle-1',
      'do the task again',
      expect.objectContaining({ requestId: unknown.deliveryId })
    )
  })

  it('treats a failure after the paste frame as an unknown write, not a rejection', async () => {
    const runtime = new FollowupRuntime()
    vi.spyOn(runtime, 'waitForTerminal').mockResolvedValue(waitResult('handle-1', true))
    vi.spyOn(runtime, 'sendTerminalAgentPrompt').mockImplementation(
      async (_handle, _prompt, options) => {
        options.onPromptWriteCommitted?.()
        throw new Error('terminal_not_writable')
      }
    )
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    runtime.deliver('handle-1', 'do the task')
    const record = await deliveryRecord(runtime)

    expect(record.outcome).toBe('write_outcome_unknown')
    expect(record.write?.result).toBe('unknown')
  })

  it('correlates the record to the write requestId and never stores the prompt', async () => {
    const runtime = new FollowupRuntime()
    vi.spyOn(runtime, 'waitForTerminal').mockResolvedValue(waitResult('handle-1', true))
    const sendTerminalAgentPrompt = vi
      .spyOn(runtime, 'sendTerminalAgentPrompt')
      .mockResolvedValue(sendResult('handle-1'))
    vi.spyOn(console, 'info').mockImplementation(() => {})

    runtime.deliver('handle-1', 'secret task text')
    const record = await deliveryRecord(runtime)

    expect(record.outcome).toBe('input_accepted')
    expect(record.deliveryId).toMatch(/^[0-9a-f-]{36}$/)
    expect(sendTerminalAgentPrompt).toHaveBeenCalledWith(
      'handle-1',
      'secret task text',
      expect.objectContaining({ requestId: record.deliveryId })
    )
    expect(JSON.stringify(record)).not.toContain('secret task text')
  })

  it('keeps the finished record readable after a runtime restart (issue #498)', async () => {
    const first = new FollowupRuntime()
    vi.spyOn(first, 'waitForTerminal').mockResolvedValue(waitResult('handle-restart', true))
    vi.spyOn(first, 'sendTerminalAgentPrompt').mockResolvedValue(sendResult('handle-restart'))
    vi.spyOn(console, 'info').mockImplementation(() => {})

    first.deliver('handle-restart', 'do the task')
    const before = await deliveryRecord(first, 'handle-restart')
    expect(before.outcome).toBe('input_accepted')

    // A fresh runtime has empty memory; the durable store answers instead and
    // still attributes the record to the runtime that produced it.
    const restarted = new FollowupRuntime()
    const after = restarted.getStartupFollowupDelivery('handle-restart')

    expect(after).not.toBeNull()
    expect(after?.outcome).toBe('input_accepted')
    expect(after?.deliveryId).toBe(before.deliveryId)
    expect(after?.waits.length).toBeGreaterThan(0)
    expect(after?.runtimeId).toBe(first.runtimeIdForTest)
    expect(after?.runtimeId).not.toBe(restarted.runtimeIdForTest)
    expect(after?.appVersion).toBe('0.0.0-test')
    expect(JSON.stringify(after)).not.toContain('do the task')
  })
})
