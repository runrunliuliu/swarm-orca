/**
 * Idle-reap timer for a persistent stdio-rpc worker. The worker reports
 * activity on every request and response; when `idleShutdownMs` of silence
 * elapses with no pending requests the hooks fire `onIdle` once. The check
 * period is capped so a long idle window still notices a busy worker
 * reasonably soon after it goes quiet.
 */

const IDLE_CHECK_MS = 30_000

export type StdioRpcIdleShutdownHooks = {
  idleShutdownMs?: number
  /** False means there is no live child to reap; no timer is armed. */
  hasLiveTarget(): boolean
  /** True while requests are in flight or the worker is disposed. */
  isBusy(): boolean
  onIdle(): void
  now?: () => number
}

export class StdioRpcIdleShutdown {
  private timer: NodeJS.Timeout | null = null
  private lastActivityAt = 0
  private readonly now: () => number

  constructor(private readonly hooks: StdioRpcIdleShutdownHooks) {
    this.now = hooks.now ?? (() => Date.now())
  }

  /** Record activity (request sent or response received) and re-arm. */
  noteActivity(): void {
    this.lastActivityAt = this.now()
    this.reschedule()
  }

  /** (Re)evaluate whether a timer should run; clears it when there is no target. */
  reschedule(): void {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    const idleMs = this.hooks.idleShutdownMs
    if (!idleMs || !this.hooks.hasLiveTarget()) {
      return
    }
    this.timer = setTimeout(() => this.fire(), Math.min(idleMs, IDLE_CHECK_MS))
    this.timer.unref?.()
  }

  stop(): void {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }

  private fire(): void {
    this.timer = null
    const idleMs = this.hooks.idleShutdownMs
    if (!idleMs || !this.hooks.hasLiveTarget()) {
      return
    }
    if (this.hooks.isBusy() || this.now() - this.lastActivityAt < idleMs) {
      this.reschedule()
      return
    }
    this.hooks.onIdle()
  }
}
