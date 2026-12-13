/**
 * Shapes for the Antigravity (`agy`) usage source, shared by the main process, the preload
 * bridge and — later — the renderer's antigravity pane (issue #211 P1).
 *
 * Token vocabulary follows the CLI's own `ModelUsageStats` protobuf rather than Codex's or
 * pi's. Verified against the binary's embedded descriptor and the conversations on this host;
 * the mapping and its evidence live in `src/main/antigravity-usage/antigravity-usage-proto.ts`.
 *
 * Two consequences of that source, both deliberate:
 *
 * - `cacheReadTokens` is a **peer** bucket: the CLI reports the uncached prompt
 *   (`input_tokens`) and the cached prefix (`cache_read_tokens`) separately, so
 *   `totalTokens` adds them. `thinkingOutputTokens` is a **subset** of `outputTokens`.
 * - Antigravity records no money for the models this build has seen (`model_cost` and
 *   `credit_cost` were absent from every generation), so `estimatedCostUsd` is `null` and
 *   `hasUnpricedModels` is true. No model price list is consulted here.
 */

export type AntigravityUsageScope = 'orca' | 'all'
export type AntigravityUsageRange = '7d' | '30d' | '90d' | 'all'
export type AntigravityUsageBreakdownKind = 'model' | 'project'

/**
 * Where the money figure in a snapshot came from. Narrower than pi's four states because
 * Antigravity has no local price list to fall back on:
 *
 * - `provider`: every counted generation carried a `model_cost`.
 * - `mixed`: some did, some did not (`hasUnpricedModels` says which side is thin).
 * - `unknown`: no counted generation carried a cost, so `estimatedCostUsd` is `null`. The
 *   tokens are still counted — this is the current state on every sampled conversation.
 */
export type AntigravityUsageCostSource = 'provider' | 'mixed' | 'unknown'

export type AntigravityUsageScanState = {
  enabled: boolean
  isScanning: boolean
  lastScanStartedAt: number | null
  lastScanCompletedAt: number | null
  lastScanError: string | null
  hasAnyAntigravityData: boolean
}

export type AntigravityUsageSummary = {
  scope: AntigravityUsageScope
  range: AntigravityUsageRange
  sessions: number
  /** Model calls: one `gen_metadata` row with a `ModelUsageStats`, not one CLI step. */
  generations: number
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  /** Subset of `outputTokens`, never an extra addend. */
  thinkingOutputTokens: number
  totalTokens: number
  /** Sum of the costs the CLI recorded. `null` when no generation carried one. */
  estimatedCostUsd: number | null
  costSource: AntigravityUsageCostSource
  /** A counted generation carried no cost, so its tokens are missing from `estimatedCostUsd`. */
  hasUnpricedModels: boolean
  topModel: string | null
  topProject: string | null
  hasAnyAntigravityData: boolean
}

export type AntigravityUsageDailyPoint = {
  day: string
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  thinkingOutputTokens: number
  totalTokens: number
}

export type AntigravityUsageBreakdownRow = {
  key: string
  label: string
  /** Quota-routing attribution from the *current* config — an inference, not history (issue #290). */
  candidateId?: string | null
  poolId?: string | null
  identityMatch?: string | null

  sessions: number
  generations: number
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  thinkingOutputTokens: number
  totalTokens: number
  estimatedCostUsd: number | null
  costSource: AntigravityUsageCostSource
}

export type AntigravityUsageSessionRow = {
  sessionId: string
  lastActiveAt: string
  durationMinutes: number
  projectLabel: string
  model: string | null
  generations: number
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  thinkingOutputTokens: number
  totalTokens: number
  estimatedCostUsd: number | null
}

export type AntigravityUsageSnapshot = {
  scanState: AntigravityUsageScanState
  summary: AntigravityUsageSummary
  daily: AntigravityUsageDailyPoint[]
  modelBreakdown: AntigravityUsageBreakdownRow[]
  projectBreakdown: AntigravityUsageBreakdownRow[]
  recentSessions: AntigravityUsageSessionRow[]
}
