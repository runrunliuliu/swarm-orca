import type { ClaudeUsageDailyPoint } from '../../../../shared/claude-usage-types'
import {
  emptyTokensByProvider,
  type UsageOverviewDailyPoint,
  type UsageOverviewDailySample,
  type UsageProviderId
} from './usage-overview-types'

export function getClaudeDailyTotal(entry: ClaudeUsageDailyPoint): number {
  return entry.inputTokens + entry.outputTokens + entry.cacheReadTokens + entry.cacheWriteTokens
}

function getIntensity(totalTokens: number, maxTokens: number): 0 | 1 | 2 | 3 | 4 {
  if (totalTokens <= 0 || maxTokens <= 0) {
    return 0
  }
  const ratio = totalTokens / maxTokens
  if (ratio <= 0.25) {
    return 1
  }
  if (ratio <= 0.5) {
    return 2
  }
  if (ratio <= 0.75) {
    return 3
  }
  return 4
}

export function countActiveDays(days: string[]): number {
  return new Set(days).size
}

function emptyDailyTotals(day: string): Omit<UsageOverviewDailyPoint, 'intensity'> {
  return {
    day,
    totalTokens: 0,
    tokensByProvider: emptyTokensByProvider()
  }
}

/**
 * Folds every included source's daily rows into one series. The per-source breakdown is keyed
 * by provider id, so a source the catalog lists but this function has never seen still lands
 * in `tokensByProvider[id]` instead of needing a field of its own.
 */
export function buildDailyOverview(
  samples: Record<UsageProviderId, readonly UsageOverviewDailySample[]>,
  included: readonly UsageProviderId[]
): UsageOverviewDailyPoint[] {
  const byDay = new Map<string, Omit<UsageOverviewDailyPoint, 'intensity'>>()

  for (const id of included) {
    for (const entry of samples[id]) {
      const current = byDay.get(entry.day) ?? emptyDailyTotals(entry.day)
      current.totalTokens += entry.totalTokens
      current.tokensByProvider[id] += entry.totalTokens
      byDay.set(entry.day, current)
    }
  }

  let maxTokens = 0
  // Why: usage history can be large enough to exceed V8's argument limit if
  // every day is spread into Math.max.
  for (const entry of byDay.values()) {
    maxTokens = Math.max(maxTokens, entry.totalTokens)
  }
  return [...byDay.values()]
    .sort((left, right) => left.day.localeCompare(right.day))
    .map((entry) => ({
      ...entry,
      intensity: getIntensity(entry.totalTokens, maxTokens)
    }))
}

export function formatLocalDay(date: Date): string {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

export function getRecentUsageDays(
  daily: UsageOverviewDailyPoint[],
  dayCount: number,
  anchorDate = new Date()
): UsageOverviewDailyPoint[] {
  const byDay = new Map(daily.map((entry) => [entry.day, entry]))
  const count = Math.max(1, Math.floor(dayCount))
  const end = new Date(anchorDate)
  end.setHours(0, 0, 0, 0)

  const result: UsageOverviewDailyPoint[] = []
  for (let offset = count - 1; offset >= 0; offset--) {
    const date = new Date(end)
    date.setDate(end.getDate() - offset)
    const day = formatLocalDay(date)
    result.push(byDay.get(day) ?? { ...emptyDailyTotals(day), intensity: 0 })
  }
  return result
}

/**
 * Re-colours a window of days against its own peak. The grid shows a fixed number of days while
 * the selected range can be the whole history, so intensities computed over all history let one
 * distant peak flatten every day on screen.
 */
export function withWindowIntensity(
  days: readonly UsageOverviewDailyPoint[]
): UsageOverviewDailyPoint[] {
  let maxTokens = 0
  for (const entry of days) {
    maxTokens = Math.max(maxTokens, entry.totalTokens)
  }
  return days.map((entry) => ({
    ...entry,
    intensity: getIntensity(entry.totalTokens, maxTokens)
  }))
}

/**
 * The busiest day of exactly what is on screen: the "best day" badge must not name a day the
 * grid has no cell for.
 */
export function bestDayOf(
  days: readonly UsageOverviewDailyPoint[]
): UsageOverviewDailyPoint | null {
  let best: UsageOverviewDailyPoint | null = null
  for (const entry of days) {
    if (entry.totalTokens > 0 && (!best || entry.totalTokens > best.totalTokens)) {
      best = entry
    }
  }
  return best
}
