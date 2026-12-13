export type CodebuddyUsageScope = 'orca' | 'all'
export type CodebuddyUsageRange = '7d' | '30d' | '90d' | 'all'
export type CodebuddyUsageBreakdownKind = 'model' | 'project'

export type CodebuddyUsageScanState = {
  enabled: boolean
  isScanning: boolean
  lastScanStartedAt: number | null
  lastScanCompletedAt: number | null
  lastScanError: string | null
  hasAnyCodebuddyData: boolean
}

type CodebuddyUsageTokenTotals = {
  inputTokens: number
  /** Subset of `inputTokens`, as `rawUsage.prompt_tokens_details.cached_tokens` reports it. */
  cachedInputTokens: number
  outputTokens: number
  /** Subset of `outputTokens`, as `rawUsage.completion_tokens_details.reasoning_tokens` reports it. */
  reasoningOutputTokens: number
  totalTokens: number
}

export type CodebuddyUsageSummary = CodebuddyUsageTokenTotals & {
  scope: CodebuddyUsageScope
  range: CodebuddyUsageRange
  sessions: number
  events: number
  topModel: string | null
  topProject: string | null
  hasAnyCodebuddyData: boolean
}

export type CodebuddyUsageDailyPoint = CodebuddyUsageTokenTotals & { day: string }

export type CodebuddyUsageBreakdownRow = CodebuddyUsageTokenTotals & {
  key: string
  label: string
  /** Quota-routing attribution from the *current* config — an inference, not history (issue #290). */
  candidateId?: string | null
  poolId?: string | null
  identityMatch?: string | null

  sessions: number
  events: number
}

export type CodebuddyUsageSessionRow = CodebuddyUsageTokenTotals & {
  sessionId: string
  lastActiveAt: string
  durationMinutes: number
  projectLabel: string
  model: string | null
  events: number
}

export type CodebuddyUsageSnapshot = {
  scanState: CodebuddyUsageScanState
  summary: CodebuddyUsageSummary
  daily: CodebuddyUsageDailyPoint[]
  modelBreakdown: CodebuddyUsageBreakdownRow[]
  projectBreakdown: CodebuddyUsageBreakdownRow[]
  recentSessions: CodebuddyUsageSessionRow[]
}
