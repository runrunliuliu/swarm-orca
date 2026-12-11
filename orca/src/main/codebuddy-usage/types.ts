import type {
  UsageDailyAggregate,
  UsageLocationBreakdown,
  UsageLocationModelBreakdown,
  UsageModelBreakdown,
  UsageSession
} from '../usage/usage-rollup-records'

/** CodeBuddy logs carry no price, so the shared rollups get no extra metric. */
export type CodebuddyUsageMetric = Record<never, never>

export type CodebuddyUsageLocationBreakdown = UsageLocationBreakdown<CodebuddyUsageMetric>
export type CodebuddyUsageModelBreakdown = UsageModelBreakdown<CodebuddyUsageMetric>
export type CodebuddyUsageLocationModelBreakdown = UsageLocationModelBreakdown<CodebuddyUsageMetric>
export type CodebuddyUsageSession = UsageSession<CodebuddyUsageMetric>
export type CodebuddyUsageDailyAggregate = UsageDailyAggregate<CodebuddyUsageMetric>

export type CodebuddyUsageProcessedFile = {
  path: string
  mtimeMs: number
  size: number
}

export type CodebuddyUsagePersistedFile = CodebuddyUsageProcessedFile & {
  sessions: CodebuddyUsageSession[]
  dailyAggregates: CodebuddyUsageDailyAggregate[]
  /** Event keys this file counted, so a record copied into another log counts once. */
  ownedEventKeys: string[]
  /** True when this file skipped events another file owned; only these reparse when an owner vanishes. */
  hasDeferredClaims: boolean
}

export type CodebuddyUsagePersistedState = {
  schemaVersion: number
  worktreeFingerprint: string | null
  processedFiles: CodebuddyUsagePersistedFile[]
  sessions: CodebuddyUsageSession[]
  dailyAggregates: CodebuddyUsageDailyAggregate[]
  scanState: {
    enabled: boolean
    lastScanStartedAt: number | null
    lastScanCompletedAt: number | null
    lastScanError: string | null
  }
}

export type CodebuddyUsageParsedEvent = {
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

export type CodebuddyUsageAttributedEvent = CodebuddyUsageParsedEvent & {
  day: string
  projectKey: string
  projectLabel: string
  repoId: string | null
  worktreeId: string | null
}
