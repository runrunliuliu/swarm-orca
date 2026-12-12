import { runProcess } from '../../shared/child-process/run-process'
import type {
  ProviderRateLimits,
  RateLimitBucket,
  RateLimitWindow
} from '../../shared/rate-limit-types'

const AGY_USAGE_TIMEOUT_MS = 30_000
const FIVE_HOUR_MINUTES = 300
const WEEKLY_MINUTES = 10_080

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function clampPercent(value: number): number {
  return Math.min(100, Math.max(0, Math.round(value)))
}

function toRateLimitWindow(bucket: RateLimitBucket): RateLimitWindow {
  return {
    usedPercent: bucket.usedPercent,
    windowMinutes: bucket.windowMinutes,
    resetsAt: bucket.resetsAt,
    resetDescription: bucket.resetDescription
  }
}

export function parseAntigravityCliUsageJson(
  stdout: string,
  now = Date.now()
): ProviderRateLimits | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout)
  } catch {
    return null
  }
  if (!isRecord(parsed) || parsed.status !== 'SUCCESS') {
    return null
  }
  const command = parsed.command
  if (!isRecord(command) || command.name !== 'usage' || !isRecord(command.data)) {
    return null
  }
  const groups = command.data.groups
  if (!Array.isArray(groups)) {
    return null
  }

  const buckets: RateLimitBucket[] = []
  let fiveHourBuckets: RateLimitBucket[] = []
  let weeklyBuckets: RateLimitBucket[] = []

  for (const group of groups) {
    if (!isRecord(group) || !Array.isArray(group.buckets)) {
      continue
    }
    for (const rawBucket of group.buckets) {
      if (!isRecord(rawBucket)) {
        continue
      }
      const id = typeof rawBucket.id === 'string' && rawBucket.id.trim() ? rawBucket.id.trim() : null
      const remaining =
        typeof rawBucket.remaining_fraction === 'number' &&
        Number.isFinite(rawBucket.remaining_fraction)
          ? rawBucket.remaining_fraction
          : null
      if (!id || remaining === null) {
        continue
      }
      const windowKind = rawBucket.window === 'weekly' ? 'weekly' : '5h'
      const resetTimeStr = typeof rawBucket.reset_time === 'string' ? rawBucket.reset_time : null
      const parsedReset = resetTimeStr ? Date.parse(resetTimeStr) : Number.NaN
      const resetsAt = Number.isFinite(parsedReset) ? parsedReset : null

      const bucket: RateLimitBucket = {
        name: id,
        usedPercent: clampPercent((1 - remaining) * 100),
        windowMinutes: windowKind === 'weekly' ? WEEKLY_MINUTES : FIVE_HOUR_MINUTES,
        resetsAt,
        resetDescription: resetTimeStr
      }
      buckets.push(bucket)
      if (windowKind === 'weekly') {
        weeklyBuckets = [...weeklyBuckets, bucket]
      } else {
        fiveHourBuckets = [...fiveHourBuckets, bucket]
      }
    }
  }

  if (buckets.length === 0) {
    return null
  }

  const preferredSession =
    fiveHourBuckets.find((bucket) => bucket.name === 'gemini-5h') ?? fiveHourBuckets[0] ?? null
  const preferredWeekly =
    weeklyBuckets.find((bucket) => bucket.name === 'gemini-weekly') ?? weeklyBuckets[0] ?? null

  return {
    provider: 'antigravity',
    session: preferredSession ? toRateLimitWindow(preferredSession) : null,
    weekly: preferredWeekly ? toRateLimitWindow(preferredWeekly) : null,
    buckets,
    updatedAt: now,
    error: null,
    status: 'ok',
    usageMetadata: {
      source: 'cli',
      attemptedSources: ['cli'],
      lastSuccessfulSource: 'cli'
    }
  }
}

function cliFailure(error: string): ProviderRateLimits {
  return {
    provider: 'antigravity',
    session: null,
    weekly: null,
    updatedAt: Date.now(),
    status: 'error',
    error,
    usageMetadata: { attemptedSources: ['cli'] }
  }
}

export async function fetchAntigravityCliRateLimits(
  signal?: AbortSignal
): Promise<ProviderRateLimits | null> {
  if (signal?.aborted) {
    return null
  }
  try {
    const result = await runProcess({
      program: 'agy',
      args: ['usage', '--json'],
      timeoutMs: AGY_USAGE_TIMEOUT_MS,
      signal
    })
    if (signal?.aborted) {
      return null
    }
    if (result.timedOut) {
      return cliFailure(`agy usage timed out after ${AGY_USAGE_TIMEOUT_MS / 1000}s.`)
    }
    if (result.code !== 0) {
      return cliFailure('agy usage failed.')
    }
    return parseAntigravityCliUsageJson(result.stdout) ?? cliFailure('Invalid agy usage response.')
  } catch (error) {
    if (signal?.aborted || (error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
      return null
    }
    return cliFailure('Could not run agy usage.')
  }
}
