import { randomUUID } from 'node:crypto'
import type {
  AutoEvolveCenterDiagnosticsContext,
  AutoEvolveCenterFeedMessage,
  AutoEvolveCenterFeedStatus,
  AutoEvolveCenterResult,
  AutoEvolveCenterSnapshot
} from '../../shared/auto-evolve-center-types'

export const AUTO_EVOLVE_CENTER_FEED_POLL_MS = 15_000

export type AutoEvolveCenterFeedFetch = (
  diagnostics: AutoEvolveCenterDiagnosticsContext
) => Promise<{
  result: AutoEvolveCenterResult
  /** Fingerprint of the config the fetch resolved under; '' = unconfigured. */
  configVersion: string
}>

export type AutoEvolveCenterFeedDeps = {
  fetchSnapshot: AutoEvolveCenterFeedFetch
  /** Synchronous fingerprint of the currently resolved config ('' = none). */
  configVersion: () => string
  now?: () => number
  pollIntervalMs?: number
  createRequestId?: () => string
  /** Main-owned sink hook for coalescing correlation records (#651). */
  reportDiagnostics?: (record: Record<string, unknown>) => void
}

type FeedState = {
  version: number
  configVersion: string
  status: AutoEvolveCenterFeedStatus
  snapshot: AutoEvolveCenterSnapshot | null
  fetchedAt: number | null
  error: string | null
}

function messageOf(state: FeedState): AutoEvolveCenterFeedMessage {
  return {
    version: state.version,
    configVersion: state.configVersion,
    status: state.status,
    snapshot: state.snapshot,
    fetchedAt: state.fetchedAt,
    error: state.error,
    stale: state.status === 'error' && state.snapshot !== null
  }
}

/**
 * App-resident snapshot subscription (#392). One polling loop serves every
 * window: subscribers share a single in-flight read, refreshes requested
 * while a fetch runs collapse into one follow-up, and the timer is released
 * when the last subscriber leaves. Only the read-only `snapshot` action is
 * ever polled — refresh never triggers recheck, scheduling or resume.
 *
 * Late responses: every read binds the config fingerprint and the applied
 * sequence at issue time and re-validates both when the promise settles —
 * a result or failure from a superseded config or one an operation has
 * already overwritten is discarded, never broadcast.
 */
export class AutoEvolveCenterSnapshotFeed {
  private state: FeedState = {
    version: 0,
    configVersion: '',
    status: 'loading',
    snapshot: null,
    fetchedAt: null,
    error: null
  }
  private readonly subscribers = new Set<(message: AutoEvolveCenterFeedMessage) => void>()
  private timer: ReturnType<typeof setInterval> | null = null
  private inFlight: Promise<void> | null = null
  private refreshQueued = false
  /** Bumped by every authoritative apply; a read issued before the bump is stale. */
  private appliedSeq = 0
  private readonly now: () => number
  private readonly pollIntervalMs: number
  private readonly createRequestId: () => string
  private nextDiagnostics: AutoEvolveCenterDiagnosticsContext | undefined
  private executingContext: AutoEvolveCenterDiagnosticsContext | null = null

  constructor(private readonly deps: AutoEvolveCenterFeedDeps) {
    this.now = deps.now ?? Date.now
    this.pollIntervalMs = deps.pollIntervalMs ?? AUTO_EVOLVE_CENTER_FEED_POLL_MS
    this.createRequestId = deps.createRequestId ?? randomUUID
  }

  /** Latest broadcast state without subscribing or kicking a fetch — the
   *  read-only peek a background aggregator (BOT briefing) needs. */
  currentMessage(): AutoEvolveCenterFeedMessage {
    return messageOf(this.state)
  }

  subscribe(sender: (message: AutoEvolveCenterFeedMessage) => void): () => void {
    this.subscribers.add(sender)
    if (this.subscribers.size === 1) {
      this.timer = setInterval(() => void this.refresh(), this.pollIntervalMs)
    }
    // The current state goes out synchronously so a late joiner never waits
    // a poll interval for its first frame; the kicked fetch is shared with
    // any read already in flight rather than queued behind it.
    sender(messageOf(this.state))
    void this.kick()
    return () => {
      this.subscribers.delete(sender)
      if (this.subscribers.size === 0 && this.timer !== null) {
        clearInterval(this.timer)
        this.timer = null
      }
    }
  }

  /** Coalesced read: concurrent callers share the in-flight fetch, and at
   *  most one follow-up runs afterwards. `diagnostics` correlates a
   *  renderer-initiated refresh; timer polls generate their own feed-poll id. */
  refresh(diagnostics?: AutoEvolveCenterDiagnosticsContext): Promise<void> {
    if (this.inFlight) {
      this.refreshQueued = true
      if (diagnostics !== undefined) {
        this.deps.reportDiagnostics?.({
          type: 'auto-evolve-center.feed',
          event: 'refresh-reused-in-flight',
          callerRequestId: diagnostics.requestId,
          trigger: diagnostics.trigger,
          executingRequestId: this.executingContext?.requestId ?? null
        })
        this.nextDiagnostics = diagnostics
      }
      return this.inFlight
    }
    this.nextDiagnostics = diagnostics
    return this.kick()
  }

  /** Fold a mutation's returned snapshot into the shared state so every
   *  window observes the post-operation view without its own re-read.
   *  `configVersion` is the fingerprint captured when the operation was
   *  issued; a result from a runtime that has since been replaced is
   *  foreign state and dropped. */
  applyResult(result: AutoEvolveCenterResult, configVersion?: string): void {
    if (configVersion !== undefined && configVersion !== this.safeConfigVersion()) {
      return
    }
    const current = this.safeConfigVersion()
    if (current !== this.state.configVersion) {
      this.set({
        configVersion: current,
        snapshot: null,
        fetchedAt: null,
        status: 'loading',
        error: null
      })
    }
    if (result.status === 'ok' && 'snapshot' in result) {
      this.set({
        status: 'ok',
        snapshot: result.snapshot,
        fetchedAt: this.now(),
        error: null
      })
    } else if (result.status === 'unconfigured') {
      this.set({ status: 'unconfigured', snapshot: null, fetchedAt: null, error: null })
    }
  }

  private kick(): Promise<void> {
    if (this.inFlight) {
      return this.inFlight
    }
    this.inFlight = this.pump().finally(() => {
      this.inFlight = null
    })
    return this.inFlight
  }

  private async pump(): Promise<void> {
    let followUp = false
    do {
      this.refreshQueued = false
      const diagnostics = this.nextDiagnostics
      this.nextDiagnostics = undefined
      await this.fetchOnce(diagnostics, followUp)
      followUp = true
    } while (this.refreshQueued && this.subscribers.size > 0)
  }

  private async fetchOnce(
    diagnostics: AutoEvolveCenterDiagnosticsContext | undefined,
    followUp: boolean
  ): Promise<void> {
    // Resolve the fingerprint before reading: a runtime switch clears the old
    // runtime's data up front, so a failed fetch under the new config can
    // never leave foreign state looking fresh.
    const requestConfig = this.safeConfigVersion()
    if (requestConfig !== this.state.configVersion) {
      this.set({
        configVersion: requestConfig,
        status: 'loading',
        snapshot: null,
        fetchedAt: null,
        error: null
      })
    }
    const requestSeq = this.appliedSeq
    const context: AutoEvolveCenterDiagnosticsContext = diagnostics ?? {
      requestId: this.createRequestId(),
      trigger: 'feed-poll'
    }
    if (followUp && diagnostics !== undefined) {
      this.deps.reportDiagnostics?.({
        type: 'auto-evolve-center.feed',
        event: 'refresh-follow-up',
        callerRequestId: diagnostics.requestId,
        executingRequestId: context.requestId,
        trigger: context.trigger
      })
    }
    this.executingContext = context
    try {
      const { result, configVersion } = await this.deps.fetchSnapshot(context)
      const liveConfig = this.safeConfigVersion()
      if (liveConfig !== configVersion || this.appliedSeq !== requestSeq) {
        // Superseded while in flight — by a config switch or by an
        // operation result that is already newer. Only a config switch
        // needs a follow-up read; an applied operation result is fresher
        // than anything this read could return.
        if (liveConfig !== configVersion) {
          this.refreshQueued = true
        }
        return
      }
      if (result.status === 'ok' && 'snapshot' in result) {
        this.set({
          status: 'ok',
          snapshot: result.snapshot,
          fetchedAt: this.now(),
          error: null
        })
      } else {
        this.set({ status: 'unconfigured', snapshot: null, fetchedAt: null, error: null })
      }
    } catch (cause) {
      const liveConfig = this.safeConfigVersion()
      if (liveConfig !== requestConfig || this.appliedSeq !== requestSeq) {
        if (liveConfig !== requestConfig) {
          this.refreshQueued = true
        }
        return
      }
      // A failed refresh keeps the last good snapshot and its success time;
      // `stale` in the broadcast is what forbids confirming against it.
      this.set({
        status: 'error',
        error: cause instanceof Error ? cause.message : String(cause)
      })
    } finally {
      this.executingContext = null
    }
  }

  private set(patch: Partial<FeedState>): void {
    this.appliedSeq += 1
    this.state = { ...this.state, ...patch, version: this.state.version + 1 }
    this.publish()
  }

  private safeConfigVersion(): string {
    try {
      return this.deps.configVersion()
    } catch {
      return 'invalid'
    }
  }

  private publish(): void {
    const message = messageOf(this.state)
    for (const sender of this.subscribers) {
      sender(message)
    }
  }
}
