import { afterEach, describe, expect, it, vi } from 'vitest'
import { OrcaRuntimeService } from './orca-runtime'
import { AGENT_PROMPT_STALLED_ERROR } from './agent-prompt-submission-verification'
import type { RuntimeTerminalSend, RuntimeTerminalWait } from '../../shared/runtime-types'

class FollowupRuntime extends OrcaRuntimeService {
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

describe('worktree startup follow-up prompt delivery', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('waits for the agent composer, then sends through the agent-prompt writer', async () => {
    const runtime = new FollowupRuntime()
    const waitForTerminal = vi
      .spyOn(runtime, 'waitForTerminal')
      .mockResolvedValue(waitResult('handle-1', true))
    const sendTerminalAgentPrompt = vi
      .spyOn(runtime, 'sendTerminalAgentPrompt')
      .mockResolvedValue(sendResult('handle-1'))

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
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    runtime.deliver('handle-1', 'do the task')
    await vi.waitFor(() => expect(warn).toHaveBeenCalled())

    expect(sendTerminalAgentPrompt).not.toHaveBeenCalled()
  })

  it('treats a stalled submission as delivered instead of resending', async () => {
    const runtime = new FollowupRuntime()
    vi.spyOn(runtime, 'waitForTerminal').mockResolvedValue(waitResult('handle-1', true))
    vi.spyOn(runtime, 'sendTerminalAgentPrompt').mockRejectedValue(
      new Error(AGENT_PROMPT_STALLED_ERROR)
    )
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    runtime.deliver('handle-1', 'do the task')
    // The stall verdict is raised after the write, so it counts as delivered:
    // no warning, and nothing resends the prompt into a live TUI.
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(warn).not.toHaveBeenCalled()
  })
})
