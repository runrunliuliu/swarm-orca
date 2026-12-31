import type {
  UsageDailyAggregate,
  UsageLocationBreakdown,
  UsageLocationModelBreakdown,
  UsageModelBreakdown,
  UsageSession
} from '../usage/usage-rollup-records'

/**
 * Trae rollout logs carry no price; the metric slot instead tracks whether each
 * record's cache split was actually reported. The built-in `trae` gateway omits
 * every cache field (serde `skip_serializing_if`), which must read as unmeasured —
 * never as a measured 0% hit rate.
 */
export type TraeUsageMetric = {
  /** Input tokens folded from records that carried no cache fields. */
  unmeasuredInputTokens: number
  /** Records that carried at least one cache field; drives `hasReportedCache`. */
  cacheReportedEvents: number
}

export type TraeUsageLocationBreakdown = UsageLocationBreakdown<TraeUsageMetric>
export type TraeUsageModelBreakdown = UsageModelBreakdown<TraeUsageMetric>
export type TraeUsageLocationModelBreakdown = UsageLocationModelBreakdown<TraeUsageMetric>
export type TraeUsageSession = UsageSession<TraeUsageMetric>
export type TraeUsageDailyAggregate = UsageDailyAggregate<TraeUsageMetric>

export type TraeUsageProcessedFile = {
  path: string
  mtimeMs: number
  size: number
}

export type TraeUsagePersistedFile = TraeUsageProcessedFile & {
  sessions: TraeUsageSession[]
  dailyAggregates: TraeUsageDailyAggregate[]
  /** Event keys this file counted, so a record copied into another log counts once. */
  ownedEventKeys: string[]
  /** True when this file skipped events another file owned; only these reparse when an owner vanishes. */
  hasDeferredClaims: boolean
}

export type TraeUsagePersistedState = {
  schemaVersion: number
  worktreeFingerprint: string | null
  processedFiles: TraeUsagePersistedFile[]
  sessions: TraeUsageSession[]
  dailyAggregates: TraeUsageDailyAggregate[]
  scanState: {
    enabled: boolean
    lastScanStartedAt: number | null
    lastScanCompletedAt: number | null
    lastScanError: string | null
  }
}

export type TraeUsageParsedEvent = {
  sessionId: string
  timestamp: string
  eventKey: string
  model: string | null
  cwd: string | null
  inputTokens: number
  cachedInputTokens: number
  /** True when the record carried cache telemetry; false means unmeasured, not zero. */
  cacheReported: boolean
  outputTokens: number
  reasoningOutputTokens: number
  totalTokens: number
}

export type TraeUsageAttributedEvent = TraeUsageParsedEvent & {
  day: string
  projectKey: string
  projectLabel: string
  repoId: string | null
  worktreeId: string | null
}
