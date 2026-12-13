/**
 * Shapes for the pi usage source (`~/.pi/agent/sessions/*.jsonl`), shared by the main
 * process, the preload bridge and — later — the renderer's pi pane.
 *
 * Token vocabulary follows pi's own log rather than Codex's: pi writes `cacheRead` and
 * `cacheWrite` as peers of `input`, so the shared rollup's `cachedInputTokens` carries
 * `cacheRead` here and `cacheWrite` rides along as a separate counter. See
 * `src/main/pi-usage/pi-usage-provider.ts` for the fixture that pins that relationship.
 */

export type PiUsageScope = 'orca' | 'all'
export type PiUsageRange = '7d' | '30d' | '90d' | 'all'
export type PiUsageBreakdownKind = 'model' | 'project'

/**
 * Where the money figure in a snapshot came from. Every pi turn carries
 * `usage.cost.total`, but pi also records whether the provider reported that number
 * (`cost.totalFromProvider`) or computed it locally from its model price list:
 *
 * - `provider`: every counted turn had a price and every price was provider-reported.
 * - `estimated`: every counted turn had a price and every price was locally computed by
 *   pi (`totalFromProvider !== true`). This is the usual case: pi prices from its own
 *   model store, not from the API response.
 * - `mixed`: at least one price exists, but the counted turns are not uniform — some
 *   prices came from the provider, others were estimated, or some turns carried no price
 *   at all (`hasUnpricedModels` says which).
 * - `unknown`: no counted turn carried any price, so `estimatedCostUsd` is `null`. The
 *   turn's tokens are still counted.
 */
export type PiUsageCostSource = 'provider' | 'estimated' | 'mixed' | 'unknown'

export type PiUsageScanState = {
  enabled: boolean
  isScanning: boolean
  lastScanStartedAt: number | null
  lastScanCompletedAt: number | null
  lastScanError: string | null
  hasAnyPiData: boolean
}

export type PiUsageSummary = {
  scope: PiUsageScope
  range: PiUsageRange
  sessions: number
  /** Model turns: assistant messages that carried a `usage` record. */
  turns: number
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  /** Subset of `outputTokens`, never an extra addend — the log's `totalTokens` excludes it. */
  reasoningOutputTokens: number
  totalTokens: number
  /** Sum of the prices pi recorded. `null` when no turn carried one. */
  estimatedCostUsd: number | null
  costSource: PiUsageCostSource
  /** A counted turn carried no price, so its tokens are missing from `estimatedCostUsd`. */
  hasUnpricedModels: boolean
  topModel: string | null
  topProject: string | null
  hasAnyPiData: boolean
}

export type PiUsageDailyPoint = {
  day: string
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  reasoningOutputTokens: number
  totalTokens: number
}

export type PiUsageBreakdownRow = {
  key: string
  label: string
  /** Raw observed model name (pi's short model id), when the row is a model row. */
  model?: string | null
  /** Provider the usage records named; null/absent = the source did not record one. */
  provider?: string | null
  reasoningEffort?: string | null
  /** Quota-routing attribution from the *current* config — an inference, not history. */
  candidateId?: string | null
  poolId?: string | null
  identityMatch?: string | null
  sessions: number
  turns: number
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  reasoningOutputTokens: number
  totalTokens: number
  estimatedCostUsd: number | null
  costSource: PiUsageCostSource
}

export type PiUsageSessionRow = {
  sessionId: string
  lastActiveAt: string
  durationMinutes: number
  projectLabel: string
  model: string | null
  turns: number
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  reasoningOutputTokens: number
  totalTokens: number
  estimatedCostUsd: number | null
}

export type PiUsageSnapshot = {
  scanState: PiUsageScanState
  summary: PiUsageSummary
  daily: PiUsageDailyPoint[]
  modelBreakdown: PiUsageBreakdownRow[]
  projectBreakdown: PiUsageBreakdownRow[]
  recentSessions: PiUsageSessionRow[]
}

/**
 * Scanner catalog contract (issue #211 P1). One register in the main process
 * (`src/main/usage/usage-provider-registry.ts`) decides which sources support scanning and
 * in which display order; this is only the shape that crosses IPC, so the renderer never
 * keeps its own provider list.
 *
 * These two types live here because `src/shared` is the only module both the registry and
 * the preload bridge may import without a main → preload dependency.
 */
export type UsageProviderDetection = 'detected' | 'not_detected' | 'unknown'

export type UsageProviderCatalogEntry = {
  id: string
  label: string
  supportsScan: boolean
  detection: UsageProviderDetection
  enabled: boolean
  isScanning: boolean
  hasData: boolean
}

export type UsageProviderCatalog = {
  providers: UsageProviderCatalogEntry[]
}
