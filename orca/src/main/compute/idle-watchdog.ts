import { appendFileSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { computeStateDir, type ComputeOwnershipRecord } from './compute-ownership'
import type { ComputeService } from './compute-service'

const DEFAULT_INTERVAL_MS = 60_000

export type ComputeWatchdogAuditEntry = {
  ts: string
  action: 'idle_stop' | 'idle_stop_error' | 'idle_stop_skipped'
  sessionId: string
  provider?: string
  reason?: string
  detail?: string
}

export type ComputeIdleWatchdogOptions = {
  service: Pick<ComputeService, 'ownership' | 'getGuardrails' | 'job' | 'down'>
  /** Sweep period; the first sweep runs one interval after start. */
  intervalMs?: number
  now?: () => number
  /** Audit JSONL path; defaults to `<compute state dir>/audit.log`. */
  auditPath?: string
  homeDir?: string
}

export type ComputeIdleWatchdogTickResult = {
  stopped: string[]
  skipped: { sessionId: string; reason: string }[]
  errors: { sessionId: string; message: string }[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/** Extract job entries from the provider's `job list` payload, tolerating both bare arrays and `{jobs: [...]}` envelopes. */
function jobEntries(data: unknown): Record<string, unknown>[] {
  const list = Array.isArray(data) ? data : isRecord(data) ? data.jobs : undefined
  if (!Array.isArray(list)) {
    return []
  }
  return list.filter(isRecord)
}

function hasActiveJobs(data: unknown): boolean {
  return jobEntries(data).some((job) => {
    const status = asString(job.status)?.toLowerCase()
    return status === 'running' || status === 'queued' || status === 'pending'
  })
}

function idleSinceMs(record: ComputeOwnershipRecord): number | null {
  const stamp = record.lastActivityAt ?? record.createdAt
  const parsed = Date.parse(stamp)
  return Number.isNaN(parsed) ? null : parsed
}

/**
 * Periodic sweep that releases compute sessions idle longer than
 * `guardrails.autoStopIdleMinutes`, unless the record is `keepAlive` or the
 * provider still reports a queued/running job for it. Every stop and failure
 * lands in the audit JSONL so a billed session is never released silently.
 */
export class ComputeIdleWatchdog {
  private readonly service: ComputeIdleWatchdogOptions['service']
  private readonly intervalMs: number
  private readonly now: () => number
  private readonly auditPath: string
  private timer: ReturnType<typeof setInterval> | undefined
  private sweeping = false

  constructor(options: ComputeIdleWatchdogOptions) {
    this.service = options.service
    this.intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS
    this.now = options.now ?? (() => Date.now())
    this.auditPath =
      options.auditPath ?? join(computeStateDir(options.homeDir ?? homedir()), 'audit.log')
  }

  start(): void {
    if (this.timer) {
      return
    }
    this.timer = setInterval(() => {
      void this.tick().catch(() => undefined)
    }, this.intervalMs)
    this.timer.unref?.()
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = undefined
    }
  }

  private audit(entry: Omit<ComputeWatchdogAuditEntry, 'ts'>): void {
    try {
      mkdirSync(dirname(this.auditPath), { recursive: true })
      appendFileSync(
        this.auditPath,
        `${JSON.stringify({ ts: new Date(this.now()).toISOString(), ...entry })}\n`
      )
    } catch {
      // Audit must never take the watchdog down with it.
    }
  }

  /** One sweep; exposed for tests so no real timers are needed. */
  async tick(): Promise<ComputeIdleWatchdogTickResult> {
    const result: ComputeIdleWatchdogTickResult = { stopped: [], skipped: [], errors: [] }
    if (this.sweeping) {
      return result
    }
    this.sweeping = true
    try {
      const idleMinutes = this.service.getGuardrails()?.autoStopIdleMinutes
      if (typeof idleMinutes !== 'number' || idleMinutes <= 0) {
        return result
      }
      const cutoff = this.now() - idleMinutes * 60_000
      for (const record of this.service.ownership().filter((r) => !r.released)) {
        if (record.keepAlive) {
          continue
        }
        const idleSince = idleSinceMs(record)
        if (idleSince === null || idleSince > cutoff) {
          continue
        }
        try {
          const jobs = await this.service.job({
            provider: record.provider,
            op: 'list',
            providerSessionId: record.providerSessionId
          })
          if (hasActiveJobs(jobs)) {
            result.skipped.push({ sessionId: record.sessionId, reason: 'active_job' })
            continue
          }
        } catch {
          // Cannot prove the session is job-free, so it is not safe to stop.
          result.skipped.push({ sessionId: record.sessionId, reason: 'job_check_failed' })
          continue
        }
        try {
          await this.service.down({
            provider: record.provider,
            providerSessionId: record.providerSessionId
          })
          result.stopped.push(record.sessionId)
          this.audit({
            action: 'idle_stop',
            sessionId: record.sessionId,
            provider: record.provider,
            reason: `idle ${idleMinutes}m`
          })
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          result.errors.push({ sessionId: record.sessionId, message })
          this.audit({
            action: 'idle_stop_error',
            sessionId: record.sessionId,
            provider: record.provider,
            detail: message
          })
        }
      }
      return result
    } finally {
      this.sweeping = false
    }
  }
}

let sharedWatchdog: ComputeIdleWatchdog | undefined

/** Idempotent process-wide watchdog; returns the stop function for will-quit. */
export function startComputeIdleWatchdog(
  service: ComputeIdleWatchdogOptions['service'],
  options: Omit<ComputeIdleWatchdogOptions, 'service'> = {}
): () => void {
  if (!sharedWatchdog) {
    sharedWatchdog = new ComputeIdleWatchdog({ ...options, service })
    sharedWatchdog.start()
  }
  return () => {
    sharedWatchdog?.stop()
    sharedWatchdog = undefined
  }
}
