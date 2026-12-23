import type {
  RuntimeTerminalSend,
  RuntimeTerminalWait,
  RuntimeTerminalWaitCondition
} from '../../shared/runtime-types'
import type { RuntimeAgentPromptWriteOptions } from './runtime-terminal-contracts'
import { startSpan } from '../observability/tracer'
import type { WorktreeStartupFollowup } from './runtime-worktree-agent-startup'
import {
  classifyStartupFollowupWaitError,
  classifyStartupFollowupWriteError,
  startupFollowupOutcomeForWait,
  type StartupFollowupDeliveryOutcome,
  type StartupFollowupDeliveryRecords
} from './startup-followup-delivery'

/** Same budget `agent.launch` gives a terminal agent to reach its composer. */
const STARTUP_FOLLOWUP_READY_TIMEOUT_MS = 60_000
// One retry, and only after a readiness timeout: nothing was written yet, so a
// second bounded wait cannot double-paste. Blocked/stale/aborted waits never
// retry — a dialog or a replaced handle will not clear by waiting again.
const STARTUP_FOLLOWUP_MAX_WAIT_ATTEMPTS = 2

/** The runtime surface the delivery needs; the worktree mixin adapts itself. */
export type StartupFollowupDeliveryHost = {
  waitForTerminal(
    handle: string,
    options?: {
      condition?: RuntimeTerminalWaitCondition
      timeoutMs?: number
      signal?: AbortSignal
    }
  ): Promise<RuntimeTerminalWait>
  sendTerminalAgentPrompt(
    handle: string,
    prompt: string,
    options: RuntimeAgentPromptWriteOptions
  ): Promise<RuntimeTerminalSend>
  isExpectedProcessActive(handle: string, expectedProcess: string): Promise<boolean>
  getTerminalPromptRequestBinding(handle: string): {
    ptyId: string
    processIncarnation: string
    generation: number
  }
}

/**
 * Wait for the TUI to go idle, then hand the prompt to the runtime's one
 * agent-prompt writer (bracketed paste, per-agent submit timing, lifecycle
 * generation pinning). Every stage lands on `record` and the trace span; the
 * promise never rejects — the outcome is the record, not an exception.
 */
export async function runStartupFollowupDelivery(
  host: StartupFollowupDeliveryHost,
  records: StartupFollowupDeliveryRecords,
  handle: string,
  followup: WorktreeStartupFollowup,
  deliveryId: string
): Promise<void> {
  const record = records.begin({
    deliveryId,
    handle,
    expectedProcess: followup.expectedProcess,
    now: Date.now()
  })
  const span = startSpan('worktree.startup-followup', {
    attributes: { deliveryId, handle }
  })
  const finish = (outcome: StartupFollowupDeliveryOutcome, detail?: Record<string, unknown>) => {
    records.finish(record, outcome)
    span.setAttribute('outcome', outcome)
    if (detail) {
      for (const [key, value] of Object.entries(detail)) {
        span.setAttribute(key, value)
      }
    }
    span.end()
    return outcome
  }
  const errorText = (error: unknown): string =>
    error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200)
  const expectedProcessActive = async (): Promise<boolean> => {
    try {
      return await host.isExpectedProcessActive(handle, followup.expectedProcess)
    } catch {
      return false
    }
  }
  try {
    let ready = false
    for (let attempt = 1; attempt <= STARTUP_FOLLOWUP_MAX_WAIT_ATTEMPTS && !ready; attempt++) {
      const startedAt = Date.now()
      try {
        const wait = await host.waitForTerminal(handle, {
          condition: 'tui-idle',
          timeoutMs: STARTUP_FOLLOWUP_READY_TIMEOUT_MS
        })
        const finishedAt = Date.now()
        if (wait && !wait.satisfied) {
          // An unsatisfied wait is a composer that never opened — a trust
          // prompt, an update prompt, a dead process. Writing anyway would
          // answer whatever is on screen with the prompt.
          record.waits.push({
            attempt,
            startedAt,
            finishedAt,
            result: 'blocked',
            status: wait.status,
            ...(wait.blockedReason ? { blockedReason: wait.blockedReason } : {})
          })
          records.update(record)
          const outcome = finish('readiness_blocked', {
            blockedReason: wait.blockedReason ?? null,
            waitElapsedMs: finishedAt - record.startedAt
          })
          console.warn(
            `[worktree-create] agent did not become ready for follow-up prompt ` +
              `(${wait.blockedReason ?? wait.status}) delivery=${deliveryId} outcome=${outcome}`
          )
          return
        }
        record.waits.push({
          attempt,
          startedAt,
          finishedAt,
          result: 'satisfied',
          status: wait?.status
        })
        records.update(record)
        ready = true
      } catch (error) {
        const finishedAt = Date.now()
        const waitResult = classifyStartupFollowupWaitError(error)
        record.waits.push({
          attempt,
          startedAt,
          finishedAt,
          result: waitResult,
          error: errorText(error)
        })
        records.update(record)
        // A readiness timeout wrote nothing, so one bounded second wait is
        // safe only while the launched agent still owns the PTY: a replacement
        // foreground agent must never receive the original startup prompt.
        if (waitResult === 'timeout' && attempt < STARTUP_FOLLOWUP_MAX_WAIT_ATTEMPTS) {
          if (!(await expectedProcessActive())) {
            const outcome = finish('terminal_handle_stale', {
              waitResult,
              reason: 'expected_process_lost_before_retry',
              waitElapsedMs: finishedAt - record.startedAt
            })
            console.warn(
              `[worktree-create] startup follow-up owner changed before retry ` +
                `delivery=${deliveryId} outcome=${outcome}`
            )
            return
          }
          continue
        }
        const outcome = finish(startupFollowupOutcomeForWait(waitResult), {
          waitResult,
          waitElapsedMs: finishedAt - record.startedAt
        })
        console.warn(
          `[worktree-create] agent did not become ready for follow-up prompt ` +
            `(${waitResult}) delivery=${deliveryId} outcome=${outcome}`
        )
        return
      }
    }
    if (!ready) {
      return
    }
    // Best-effort identity capture for the record; a handle with no live PTY
    // yet still delivers — the write path re-validates before writing.
    try {
      const binding = host.getTerminalPromptRequestBinding(handle)
      record.ptyId = binding.ptyId
      record.processIncarnation = binding.processIncarnation
      record.generation = binding.generation
    } catch {
      // No live binding to record; the write below reports its own verdict.
    }
    if (!(await expectedProcessActive())) {
      const outcome = finish('terminal_handle_stale', {
        reason: 'expected_process_lost_before_write'
      })
      console.warn(
        `[worktree-create] startup follow-up owner changed before write ` +
          `delivery=${deliveryId} outcome=${outcome}`
      )
      return
    }
    const writeStartedAt = Date.now()
    let promptWriteCommitted = false
    try {
      const sent = await host.sendTerminalAgentPrompt(handle, followup.prompt, {
        inputKind: 'launch',
        // Paired: the queued path settles an unobserved turn start into an
        // `input_accepted` receipt instead of raising it; the create reply must not
        // wait out a turn the agent has already been handed.
        acceptQueued: true,
        requestId: deliveryId,
        observationTimeoutMs: 0,
        // Re-check ownership immediately before each writer phase so a
        // replacement agent is not handed the original startup prompt.
        beforeWrite: async () => {
          if (!(await expectedProcessActive())) {
            throw new Error('terminal_handle_stale')
          }
        },
        onPromptWriteCommitted: () => {
          promptWriteCommitted = true
        }
      })
      record.write = {
        startedAt: writeStartedAt,
        finishedAt: Date.now(),
        result: 'accepted',
        accepted: true,
        bytesWritten: sent.bytesWritten
      }
      records.update(record)
      const outcome = finish('input_accepted', {
        ptyId: record.ptyId,
        processIncarnation: record.processIncarnation,
        generation: record.generation,
        writeElapsedMs: record.write.finishedAt - writeStartedAt
      })
      console.info(
        `[worktree-create] startup follow-up prompt accepted ` +
          `delivery=${deliveryId} outcome=${outcome}`
      )
    } catch (error) {
      const { result, outcome: writeOutcome } = classifyStartupFollowupWriteError(error, {
        promptWriteCommitted
      })
      record.write = {
        startedAt: writeStartedAt,
        finishedAt: Date.now(),
        result,
        error: errorText(error)
      }
      records.update(record)
      const outcome = finish(writeOutcome, {
        ptyId: record.ptyId,
        processIncarnation: record.processIncarnation,
        generation: record.generation,
        writeResult: result,
        promptWriteCommitted
      })
      // A stall is raised after the write by the turn verifier; the text
      // landed, so resending would paste it twice into a live TUI.
      if (result !== 'stalled') {
        console.warn(
          `[worktree-create] failed to send startup follow-up prompt ` +
            `(${record.write.error}) delivery=${deliveryId} outcome=${outcome}`
        )
      }
    }
  } catch (error) {
    const outcome: StartupFollowupDeliveryOutcome = 'delivery_error'
    const message = errorText(error)
    records.finish(record, outcome)
    span.setAttribute('outcome', outcome)
    span.setAttribute('error', message)
    span.fail(error instanceof Error ? error : new Error(String(error)))
    span.end()
    console.warn(
      `[worktree-create] startup follow-up delivery failed ` +
        `delivery=${deliveryId} outcome=${outcome}:`,
      error
    )
  }
}
