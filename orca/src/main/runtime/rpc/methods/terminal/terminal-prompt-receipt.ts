import { randomUUID } from 'node:crypto'
import type { RuntimeTerminalSend } from '../../../../../shared/runtime-terminal-contracts'
import type { OrcaRuntimeService } from '../../../orca-runtime'

const TERMINAL_PROMPT_REPLAY_REPLACEMENT_ERRORS = new Set([
  'terminal_handle_stale',
  'terminal_not_writable',
  'terminal_gone',
  'terminal_exited'
])

export async function observeReplayedTerminalPrompt(
  runtime: OrcaRuntimeService,
  handle: string,
  replayedMutationReceipt: unknown,
  waitSubmitMs: number | undefined,
  signal: AbortSignal | undefined
): Promise<{ send: RuntimeTerminalSend } | null> {
  const replayedSend = (replayedMutationReceipt as { send?: RuntimeTerminalSend } | undefined)?.send
  if (!replayedSend?.prompt || !waitSubmitMs || waitSubmitMs <= 0) {
    return null
  }
  try {
    const prompt = await runtime.observeTerminalAgentPrompt(
      handle,
      replayedSend.prompt,
      waitSubmitMs,
      signal
    )
    return { send: { ...replayedSend, prompt } }
  } catch (error) {
    if (
      !(error instanceof Error) ||
      !TERMINAL_PROMPT_REPLAY_REPLACEMENT_ERRORS.has(error.message)
    ) {
      throw error
    }
    return {
      send: {
        ...replayedSend,
        prompt: { ...replayedSend.prompt, observation: 'incarnation_replaced' }
      }
    }
  }
}

// Why (#586): an explicit agentPrompt send that asked to submit and observe must never return
// accepted input with no receipt — that silent omission let an unready PTY swallow a prompt.
// Durable mutations keep their requestId; other callers get an explicit unsupported receipt.
export function ensureAgentPromptObservationReceipt(
  runtime: OrcaRuntimeService,
  handle: string,
  requestId: string | undefined,
  send: RuntimeTerminalSend
): RuntimeTerminalSend {
  if (send.prompt) {
    return send
  }
  try {
    return ensureUnsupportedTerminalPromptReceipt(
      runtime,
      handle,
      requestId ?? randomUUID(),
      send
    )
  } catch {
    // Why: an unreadable prompt binding leaves the receipt absent; the caller's
    // fail-closed check is the honest outcome, not a synthesized guess.
    return send
  }
}

export function ensureUnsupportedTerminalPromptReceipt(
  runtime: OrcaRuntimeService,
  handle: string,
  requestId: string,
  send: RuntimeTerminalSend
): RuntimeTerminalSend {
  if (send.prompt) {
    return send
  }
  const binding = runtime.getTerminalPromptRequestBinding(handle)
  return {
    ...send,
    prompt: {
      requestId,
      stages: ['input_accepted'],
      provider: 'unsupported',
      observation: 'unsupported',
      processIncarnation: binding.processIncarnation,
      generation: binding.generation,
      baselineWorkingSequence: 0
    }
  }
}
