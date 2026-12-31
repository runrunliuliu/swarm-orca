export type TraeUsageScope = 'orca' | 'all'
export type TraeUsageRange = '7d' | '30d' | '90d' | 'all'
export type TraeUsageBreakdownKind = 'model' | 'project'

export type TraeUsageScanState = {
  enabled: boolean
  isScanning: boolean
  lastScanStartedAt: number | null
  lastScanCompletedAt: number | null
  lastScanError: string | null
  hasAnyTraeData: boolean
}

type TraeUsageTokenTotals = {
  inputTokens: number
  /** Subset of `inputTokens`, as `usage.cached_input_tokens` reports it. */
  cachedInputTokens: number
  outputTokens: number
  /** Subset of `outputTokens`, as `usage.reasoning_output_tokens` reports it. */
  reasoningOutputTokens: number
  totalTokens: number
}

export type TraeUsageSummary = TraeUsageTokenTotals & {
  scope: TraeUsageScope
  range: TraeUsageRange
  sessions: number
  events: number
  /**
   * Input tokens whose records carried no cache fields (the built-in `trae`
   * gateway omits them). Unmeasured, not a measured zero: the overview excludes
   * this from the cache-share denominator.
   */
  unmeasuredInputTokens: number
  /** True once any counted record reported cache telemetry. */
  hasReportedCache: boolean
  topModel: string | null
  topProject: string | null
  hasAnyTraeData: boolean
}

export type TraeUsageDailyPoint = TraeUsageTokenTotals & { day: string }

export type TraeUsageBreakdownRow = TraeUsageTokenTotals & {
  key: string
  label: string
  /** Quota-routing attribution from the *current* config — an inference, not history (issue #290). */
  candidateId?: string | null
  poolId?: string | null
  identityMatch?: string | null

  sessions: number
  events: number
}

export type TraeUsageSessionRow = TraeUsageTokenTotals & {
  sessionId: string
  lastActiveAt: string
  durationMinutes: number
  projectLabel: string
  model: string | null
  events: number
}

export type TraeUsageSnapshot = {
  scanState: TraeUsageScanState
  summary: TraeUsageSummary
  daily: TraeUsageDailyPoint[]
  modelBreakdown: TraeUsageBreakdownRow[]
  projectBreakdown: TraeUsageBreakdownRow[]
  recentSessions: TraeUsageSessionRow[]
}
