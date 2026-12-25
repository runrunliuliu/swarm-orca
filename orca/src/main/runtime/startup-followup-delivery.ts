import { isAgentPromptStalledError } from './agent-prompt-submission-verification'

// Correlated record for one worktree-startup follow-up prompt delivery
// (issue #476). The create receipt returns before the prompt is written, so
// without this record a `no-turn-observed` verdict cannot say WHICH stage
// failed: readiness wait, the write itself, or a write whose turn never
// started. Records carry ids, enums, timings and byte counts only — never
// the prompt text or any screen content.
//
// Two sinks, one record: `StartupFollowupDeliveryRecords` keeps the latest
// record per handle in memory for the `terminal.startupFollowup` read, and
// the caller mirrors the finished record into the observability tracer span
// (`main.trace.ndjson`) for the durable structured trace.

export type StartupFollowupDeliveryOutcome =
  | 'in_progress'
  | 'readiness_timeout'
  | 'readiness_blocked'
  | 'readiness_error'
  | 'terminal_handle_stale'
  | 'aborted'
  | 'write_rejected'
  | 'write_outcome_unknown'
  | 'input_accepted'
  | 'accepted_turn_unobserved'
  | 'turn_observed'
  | 'delivery_error'

export type StartupFollowupWaitResult =
  | 'satisfied'
  | 'blocked'
  | 'timeout'
  | 'stale'
  | 'aborted'
  | 'error'

export type StartupFollowupWaitAttempt = {
  attempt: number
  startedAt: number
  finishedAt: number
  result: StartupFollowupWaitResult
  status?: string
  blockedReason?: string
  error?: string
}

export type StartupFollowupWriteResult = 'accepted' | 'rejected' | 'unknown' | 'stalled'

export type StartupFollowupWrite = {
  startedAt: number
  finishedAt: number
  result: StartupFollowupWriteResult
  accepted?: boolean
  bytesWritten?: number
  error?: string
}

export type StartupFollowupDeliveryRecord = {
  /** Correlates scheduling, the wait, the agent-prompt write requestId, and this record. */
  deliveryId: string
  handle: string
  expectedProcess: string
  startedAt: number
  finishedAt: number | null
  outcome: StartupFollowupDeliveryOutcome
  /**
   * Always false on this path: the follow-up send uses `observationTimeoutMs: 0`,
   * so `input_accepted` means bytes were handed to the agent prompt writer — it
   * is NOT evidence a turn started. Turn observation stays with the caller's
   * own receipt/polling.
   */
  turnObserved: boolean
  waits: StartupFollowupWaitAttempt[]
  write: StartupFollowupWrite | null
  ptyId: string | null
  processIncarnation: string | null
  generation: number | null
  /** Read-side provenance: the runtime and app version that produced the record
   *  (stamped on read or by the durable store), absent on a live in-flight record. */
  runtimeId?: string
  appVersion?: string
  recordedAt?: number
}

const MAX_DELIVERIES = 256

function errorLabel(error: unknown): string {
  if (error instanceof Error) {
    return error.message.slice(0, 200)
  }
  return String(error).slice(0, 200)
}

export function classifyStartupFollowupWaitError(error: unknown): StartupFollowupWaitResult {
  const message = error instanceof Error ? error.message : String(error)
  if (message === 'timeout') {
    return 'timeout'
  }
  if (
    message === 'terminal_handle_stale' ||
    message === 'terminal_gone' ||
    message === 'terminal_exited'
  ) {
    return 'stale'
  }
  if (message === 'request_aborted') {
    return 'aborted'
  }
  return 'error'
}

export function startupFollowupOutcomeForWait(
  result: StartupFollowupWaitResult
): StartupFollowupDeliveryOutcome {
  switch (result) {
    case 'timeout':
      return 'readiness_timeout'
    case 'blocked':
      return 'readiness_blocked'
    case 'stale':
      return 'terminal_handle_stale'
    case 'aborted':
      return 'aborted'
    default:
      return 'readiness_error'
  }
}

export function classifyStartupFollowupWriteError(
  error: unknown,
  options: { promptWriteCommitted?: boolean } = {}
): { result: StartupFollowupWriteResult; outcome: StartupFollowupDeliveryOutcome } {
  if (isAgentPromptStalledError(error)) {
    // The stall verdict is raised after the write landed; resending would
    // double-paste, so this is accepted-but-unobserved, not a rejection.
    return { result: 'stalled', outcome: 'accepted_turn_unobserved' }
  }
  const message = error instanceof Error ? error.message : String(error)
  if (message === 'request_aborted') {
    return { result: 'unknown', outcome: 'aborted' }
  }
  if (
    options.promptWriteCommitted !== true &&
    (message === 'terminal_not_writable' ||
      message === 'terminal_handle_stale' ||
      message === 'terminal_gone' ||
      message === 'terminal_exited' ||
      message === 'invalid_terminal_send')
  ) {
    return { result: 'rejected', outcome: 'write_rejected' }
  }
  // Once the initial paste frame is committed, any later failure (submit
  // failure, generation replacement, permission change) may have left text in
  // the composer; the honest verdict is unknown, never a silent resend.
  return { result: 'unknown', outcome: 'write_outcome_unknown' }
}

export class StartupFollowupDeliveryRecords {
  private readonly byId = new Map<string, StartupFollowupDeliveryRecord>()
  private readonly latestIdByHandle = new Map<string, string>()

  constructor(
    private readonly options: {
      /** Called once per finished record so a durable sink can persist it (issue #498). */
      onFinish?: (record: StartupFollowupDeliveryRecord) => void
    } = {}
  ) {}

  begin(input: {
    deliveryId: string
    handle: string
    expectedProcess: string
    now: number
  }): StartupFollowupDeliveryRecord {
    const record: StartupFollowupDeliveryRecord = {
      deliveryId: input.deliveryId,
      handle: input.handle,
      expectedProcess: input.expectedProcess,
      startedAt: input.now,
      finishedAt: null,
      outcome: 'in_progress',
      turnObserved: false,
      waits: [],
      write: null,
      ptyId: null,
      processIncarnation: null,
      generation: null
    }
    this.byId.set(record.deliveryId, record)
    this.latestIdByHandle.set(record.handle, record.deliveryId)
    this.evict()
    return record
  }

  /** In-flight visibility for the RPC read; the record object is mutated in place. */
  update(record: StartupFollowupDeliveryRecord): void {
    this.byId.set(record.deliveryId, record)
  }

  finish(record: StartupFollowupDeliveryRecord, outcome: StartupFollowupDeliveryOutcome): void {
    record.outcome = outcome
    record.finishedAt = Date.now()
    this.byId.set(record.deliveryId, record)
    this.latestIdByHandle.set(record.handle, record.deliveryId)
    this.evict()
    this.options.onFinish?.({
      ...record,
      waits: record.waits.map((wait) => ({ ...wait })),
      write: record.write ? { ...record.write } : null
    })
  }

  get(deliveryId: string): StartupFollowupDeliveryRecord | null {
    const record = this.byId.get(deliveryId)
    return record ? { ...record } : null
  }

  latestForHandle(handle: string): StartupFollowupDeliveryRecord | null {
    const id = this.latestIdByHandle.get(handle)
    const record = id ? this.byId.get(id) : undefined
    return record ? { ...record, waits: [...record.waits], write: record.write ? { ...record.write } : null } : null
  }

  private evict(): void {
    while (this.byId.size > MAX_DELIVERIES) {
      const oldest = this.byId.keys().next().value
      if (oldest === undefined) {
        return
      }
      this.byId.delete(oldest)
      for (const [handle, id] of this.latestIdByHandle) {
        if (id === oldest) {
          this.latestIdByHandle.delete(handle)
        }
      }
    }
  }
}

export { errorLabel }

