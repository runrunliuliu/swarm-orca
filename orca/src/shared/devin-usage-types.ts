export type DevinUsageScope = 'orca' | 'all'
export type DevinUsageRange = '7d' | '30d' | '90d' | 'all'
export type DevinUsageBreakdownKind = 'model' | 'project'

export type DevinUsageScanState = {
  enabled: boolean
  isScanning: boolean
  lastScanStartedAt: number | null
  lastScanCompletedAt: number | null
  lastScanError: string | null
  hasAnyDevinData: boolean
}

type DevinUsageTokenTotals = {
  inputTokens: number
  /** Subset of `inputTokens`, as the ATIF transcript reports it. */
  cachedInputTokens: number
  outputTokens: number
  reasoningOutputTokens: number
  totalTokens: number
}

export type DevinUsageSummary = DevinUsageTokenTotals & {
  scope: DevinUsageScope
  range: DevinUsageRange
  sessions: number
  events: number
  topModel: string | null
  topProject: string | null
  hasAnyDevinData: boolean
}

export type DevinUsageDailyPoint = DevinUsageTokenTotals & { day: string }

export type DevinUsageBreakdownRow = DevinUsageTokenTotals & {
  key: string
  label: string
  /** Quota-routing attribution from the *current* config — an inference, not history (issue #290). */
  candidateId?: string | null
  poolId?: string | null
  identityMatch?: string | null

  sessions: number
  events: number
}

export type DevinUsageSessionRow = DevinUsageTokenTotals & {
  sessionId: string
  lastActiveAt: string
  durationMinutes: number
  projectLabel: string
  model: string | null
  events: number
}

export type DevinUsageSnapshot = {
  scanState: DevinUsageScanState
  summary: DevinUsageSummary
  daily: DevinUsageDailyPoint[]
  modelBreakdown: DevinUsageBreakdownRow[]
  projectBreakdown: DevinUsageBreakdownRow[]
  recentSessions: DevinUsageSessionRow[]
}
