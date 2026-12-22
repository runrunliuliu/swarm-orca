import type {
  LocalBudgetCostSource,
  QuotaPoolSoftBudgetConfig
} from '../../shared/agent-quota-routing-types'
import type { PiUsageScanState } from '../../shared/pi-usage-types'
import type { PiUsageDailyAggregate, PiUsageMetric } from '../pi-usage/pi-usage-provider'
import { resolvePiCostSource } from '../pi-usage/store'

export type PiUsageCacheReader = {
  getScanState: () => Pick<
    PiUsageScanState,
    'enabled' | 'lastScanCompletedAt' | 'lastScanError'
  > & { hasAnyPiData?: boolean }
  getCachedDailyAggregates: () => readonly PiUsageDailyAggregate[]
  refresh?: (force?: boolean) => Promise<unknown>
}

/** How much the usage scan behind a local-budget reading can be trusted right
 *  now: 'fresh' only when it completed today with no error, 'stale' when it is
 *  from an earlier day or carries a scan error, and 'unverified' when the scan
 *  never completed / is disabled. Admission holds anything not 'fresh'. */
export type LocalBudgetScanFreshness = 'fresh' | 'stale' | 'unverified'

export function classifyLocalBudgetScanFreshness(
  scanState: Pick<PiUsageScanState, 'enabled' | 'lastScanCompletedAt' | 'lastScanError'>,
  now = Date.now()
): LocalBudgetScanFreshness {
  if (!scanState.enabled || scanState.lastScanCompletedAt === null) {
    return 'unverified'
  }
  if (scanState.lastScanError !== null) {
    return 'stale'
  }
  const todayKey = formatCalendarDay(new Date(now))
  const scanDay = formatCalendarDay(new Date(scanState.lastScanCompletedAt))
  return scanDay >= todayKey ? 'fresh' : 'stale'
}

export type PiSoftBudgetReading = {
  /** 0-100+ consumed percentage, or null when unavailable/unknown (never 0 for unknown). */
  usedPercent: number | null
  costSource: LocalBudgetCostSource | null
  /** Freshness of the scan the figure came from; always set when read. */
  scanFreshness?: LocalBudgetScanFreshness
}

const WINDOW_DAYS: Record<QuotaPoolSoftBudgetConfig['window'], number> = {
  daily: 1,
  weekly: 7,
  monthly: 30
}

function formatCalendarDay(date: Date): string {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

function computeCutoffDayKey(window: QuotaPoolSoftBudgetConfig['window'], now: number): string {
  const date = new Date(now)
  const days = WINDOW_DAYS[window]
  // Calendar-day arithmetic avoids DST 23h/25h drift when stepping back N days.
  const cutoff = new Date(date.getFullYear(), date.getMonth(), date.getDate() - (days - 1))
  return formatCalendarDay(cutoff)
}

export function readPiSoftBudgetUsage(
  budget: QuotaPoolSoftBudgetConfig,
  reader: PiUsageCacheReader | null,
  now = Date.now()
): PiSoftBudgetReading {
  if (!reader) {
    return { usedPercent: null, costSource: null, scanFreshness: 'unverified' }
  }
  let scanState: ReturnType<PiUsageCacheReader['getScanState']>
  let rows: readonly PiUsageDailyAggregate[]
  try {
    scanState = reader.getScanState()
    if (!scanState || !scanState.enabled || scanState.lastScanCompletedAt === null) {
      return { usedPercent: null, costSource: null, scanFreshness: 'unverified' }
    }
    rows = reader.getCachedDailyAggregates()
    if (!Array.isArray(rows)) {
      return { usedPercent: null, costSource: null, scanFreshness: 'unverified' }
    }
  } catch {
    return { usedPercent: null, costSource: null, scanFreshness: 'unverified' }
  }
  const scanFreshness = classifyLocalBudgetScanFreshness(scanState, now)

  const todayKey = formatCalendarDay(new Date(now))
  const cutoffDay = computeCutoffDayKey(budget.window, now)
  const scanDay = formatCalendarDay(new Date(scanState.lastScanCompletedAt))
  const scanIsFreshAndClean = scanDay >= todayKey && scanState.lastScanError === null
  const modelNeedle = budget.modelFilter?.trim().toLowerCase() ?? null
  // `providerFilter` is the precise path (issue #290): the row's recorded
  // provider must equal it exactly, so two suppliers' same-name models never
  // share a budget. Without it the legacy substring match on the model name
  // applies unchanged — a `/` inside `modelFilter` stays literal.
  const providerNeedle = budget.providerFilter?.trim().toLowerCase() ?? null

  let turns = 0
  let totalTokens = 0
  // In-window rows that could belong to this budget's provider but never
  // recorded one. They are neither counted nor proof of zero usage.
  let unattributedTurns = 0
  const metric: PiUsageMetric = {
    cacheWriteTokens: 0,
    costUsd: 0,
    providerPricedTurns: 0,
    estimatedPricedTurns: 0,
    unpricedTurns: 0
  }

  for (const row of rows) {
    if (row.day < cutoffDay || row.day > todayKey) {
      continue
    }
    if (providerNeedle) {
      const model = row.model?.toLowerCase() ?? ''
      // Exact, not substring: `model-x-plus` must not leak into a `model-x`
      // budget once the provider path is precise about identity (issue #290).
      const modelMatches = modelNeedle === null || model === modelNeedle
      if (!modelMatches) {
        continue
      }
      if (row.provider == null) {
        unattributedTurns += row.eventCount
        continue
      }
      if (row.provider.toLowerCase() !== providerNeedle) {
        continue
      }
    } else if (modelNeedle) {
      const model = row.model?.toLowerCase() ?? ''
      if (!model.includes(modelNeedle)) {
        continue
      }
    }
    turns += row.eventCount
    totalTokens += row.totalTokens
    metric.cacheWriteTokens += row.cacheWriteTokens
    metric.costUsd += row.costUsd
    metric.providerPricedTurns += row.providerPricedTurns
    metric.estimatedPricedTurns += row.estimatedPricedTurns
    metric.unpricedTurns += row.unpricedTurns
  }

  if (turns === 0 && providerNeedle !== null && unattributedTurns > 0) {
    // Matching-model usage exists but none recorded a provider: it may belong to
    // this pool, so "0% used" would be a guess. Report unknown, not zero.
    return { usedPercent: null, costSource: 'unknown', scanFreshness }
  }
  if (turns === 0 && !scanIsFreshAndClean) {
    // Only a clean scan covering today proves zero usage; stale or failed scans stay unknown.
    return { usedPercent: null, costSource: null, scanFreshness }
  }

  const costSource: LocalBudgetCostSource = turns === 0 ? 'unknown' : resolvePiCostSource(metric)

  const ratios: number[] = []
  if (budget.maxTokens !== undefined && budget.maxTokens > 0) {
    ratios.push((totalTokens / budget.maxTokens) * 100)
  }
  if (budget.maxCostUsd !== undefined && budget.maxCostUsd > 0) {
    if (turns === 0) {
      ratios.push(0)
    } else if (
      metric.providerPricedTurns + metric.estimatedPricedTurns > 0 &&
      !(metric.unpricedTurns > 0 && metric.costUsd === 0)
    ) {
      ratios.push((metric.costUsd / budget.maxCostUsd) * 100)
    }
    // If all turns are unpriced, or unpriced turns sit alongside $0 priced turns, cost is unknown.
  }

  if (ratios.length === 0) {
    return { usedPercent: null, costSource, scanFreshness }
  }

  return {
    usedPercent: Math.round(Math.max(...ratios) * 100) / 100,
    costSource,
    scanFreshness
  }
}

export type TokenUsageDailyRow = {
  day: string
  model: string | null
  eventCount: number
  totalTokens: number
}

export type TokenUsageCacheReader = {
  getScanState: () => {
    enabled: boolean
    lastScanCompletedAt: number | null
    lastScanError: string | null
    hasAnyData?: boolean
  }
  getCachedDailyAggregates: () => readonly TokenUsageDailyRow[]
  refresh?: (force?: boolean) => Promise<unknown>
}

export function readTokenSoftBudgetUsage(
  budget: QuotaPoolSoftBudgetConfig,
  reader: TokenUsageCacheReader | null,
  now = Date.now()
): PiSoftBudgetReading {
  if (!reader || budget.maxTokens === undefined || budget.maxTokens <= 0) {
    return { usedPercent: null, costSource: null, scanFreshness: 'unverified' }
  }
  let scanState: ReturnType<TokenUsageCacheReader['getScanState']>
  let rows: readonly TokenUsageDailyRow[]
  try {
    scanState = reader.getScanState()
    if (!scanState || !scanState.enabled || scanState.lastScanCompletedAt === null) {
      return { usedPercent: null, costSource: null, scanFreshness: 'unverified' }
    }
    rows = reader.getCachedDailyAggregates()
    if (!Array.isArray(rows)) {
      return { usedPercent: null, costSource: null, scanFreshness: 'unverified' }
    }
  } catch {
    return { usedPercent: null, costSource: null, scanFreshness: 'unverified' }
  }
  const scanFreshness = classifyLocalBudgetScanFreshness(scanState, now)

  const todayKey = formatCalendarDay(new Date(now))
  const cutoffDay = computeCutoffDayKey(budget.window, now)
  const scanDay = formatCalendarDay(new Date(scanState.lastScanCompletedAt))
  const scanIsFreshAndClean = scanDay >= todayKey && scanState.lastScanError === null
  const modelNeedle = budget.modelFilter?.trim().toLowerCase() ?? null

  let turns = 0
  let totalTokens = 0
  for (const row of rows) {
    if (row.day < cutoffDay || row.day > todayKey) {
      continue
    }
    if (modelNeedle) {
      const model = row.model?.toLowerCase() ?? ''
      if (!model.includes(modelNeedle)) {
        continue
      }
    }
    turns += row.eventCount
    totalTokens += row.totalTokens
  }

  if (turns === 0 && !scanIsFreshAndClean) {
    return { usedPercent: null, costSource: null, scanFreshness }
  }

  return {
    usedPercent: Math.round((totalTokens / budget.maxTokens) * 100 * 100) / 100,
    costSource: null,
    scanFreshness
  }
}
