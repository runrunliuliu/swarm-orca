import type {
  UsageDailyAggregate,
  UsageLocationBreakdown,
  UsageLocationModelBreakdown,
  UsageModelBreakdown,
  UsageSession
} from '../usage/usage-rollup-records'

/** Devin transcripts carry no price, so the shared rollups get no extra metric. */
export type DevinUsageMetric = Record<never, never>

export type DevinUsageLocationBreakdown = UsageLocationBreakdown<DevinUsageMetric>
export type DevinUsageModelBreakdown = UsageModelBreakdown<DevinUsageMetric>
export type DevinUsageLocationModelBreakdown = UsageLocationModelBreakdown<DevinUsageMetric>
export type DevinUsageSession = UsageSession<DevinUsageMetric>
export type DevinUsageDailyAggregate = UsageDailyAggregate<DevinUsageMetric>

export type DevinUsageProcessedFile = {
  path: string
  mtimeMs: number
  size: number
}

export type DevinUsagePersistedFile = DevinUsageProcessedFile & {
  sessions: DevinUsageSession[]
  dailyAggregates: DevinUsageDailyAggregate[]
  /** Event keys this file counted, so a transcript exported to both roots counts once. */
  ownedEventKeys: string[]
  /** True when this file skipped events another file owned; only these reparse when an owner vanishes. */
  hasDeferredClaims: boolean
}

export type DevinUsagePersistedState = {
  schemaVersion: number
  worktreeFingerprint: string | null
  processedFiles: DevinUsagePersistedFile[]
  sessions: DevinUsageSession[]
  dailyAggregates: DevinUsageDailyAggregate[]
  scanState: {
    enabled: boolean
    lastScanStartedAt: number | null
    lastScanCompletedAt: number | null
    lastScanError: string | null
  }
}

export type DevinUsageParsedEvent = {
  sessionId: string
  timestamp: string
  eventKey: string
  model: string | null
  cwd: string | null
  inputTokens: number
  cachedInputTokens: number
  outputTokens: number
  reasoningOutputTokens: number
  totalTokens: number
}

export type DevinUsageAttributedEvent = DevinUsageParsedEvent & {
  day: string
  projectKey: string
  projectLabel: string
  repoId: string | null
  worktreeId: string | null
}
