/**
 * Snapshot rollups for the Antigravity usage source — pure functions over a persisted state plus
 * a scope and range, which is exactly what the IPC layer's reads answer with.
 *
 * **Why a separate file** (it is the one module in this slice that is neither one of the
 * provider's own layers nor a test): the repository's `max-lines` rule allows 300 non-blank,
 * non-comment lines per `.ts` file, and `store.ts` plus these five builders does not fit. The
 * split is not a workaround with no other justification: `opencode-usage/snapshot-rollups.ts`
 * splits the same two responsibilities the same way, and the line it draws is useful — `store.ts`
 * owns "what is stored and scanned" (path, defaults, normalization, lifecycle, snapshot
 * assembly) and this file owns "what a read of that state computes". Nothing here reads the
 * filesystem, the clock or the scan lifecycle, so every function is directly testable from a
 * literal state.
 *
 * Each builder is the antigravity counterpart of the pi rollups, with this source's two
 * differences stated where they bite: cache reads are a peer bucket, and the money is only ever
 * what the CLI recorded.
 */
import type {
  AntigravityUsageBreakdownKind,
  AntigravityUsageBreakdownRow,
  AntigravityUsageCostSource,
  AntigravityUsageDailyPoint,
  AntigravityUsageRange,
  AntigravityUsageScope,
  AntigravityUsageSessionRow,
  AntigravityUsageSummary
} from '../../shared/antigravity-usage-types'
import { highestUsageKey } from '../usage/highest-usage-key'
import { filterUsageDaily, filterUsageSessions } from '../usage/usage-scope-filters'
import type {
  AntigravityUsageDailyAggregate,
  AntigravityUsageMetric,
  AntigravityUsagePersistedState,
  AntigravityUsageSession
} from './antigravity-usage-provider'

export function scopedAntigravityDaily(
  state: AntigravityUsagePersistedState,
  scope: AntigravityUsageScope,
  range: AntigravityUsageRange
): AntigravityUsageDailyAggregate[] {
  return filterUsageDaily(state.dailyAggregates, scope, range)
}

export function scopedAntigravitySessions(
  state: AntigravityUsagePersistedState,
  scope: AntigravityUsageScope,
  range: AntigravityUsageRange
): AntigravityUsageSession[] {
  return filterUsageSessions(state.sessions, scope, range)
}

/**
 * The three money states this source can be in, decided from counted generations only. There is
 * no `estimated` arm: unlike pi, the CLI either reports a `model_cost` or says nothing, and this
 * source never prices a model from a table of its own.
 */
export function resolveAntigravityCostSource(metric: AntigravityUsageMetric): AntigravityUsageCostSource {
  if (metric.pricedGenerations === 0) {
    return 'unknown'
  }
  return metric.unpricedGenerations > 0 ? 'mixed' : 'provider'
}


type AntigravityTotals = AntigravityUsageMetric & {
  generations: number
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  thinkingOutputTokens: number
  totalTokens: number
}

function emptyTotals(): AntigravityTotals {
  return {
    generations: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    thinkingOutputTokens: 0,
    totalTokens: 0,
    costUsd: 0,
    pricedGenerations: 0,
    unpricedGenerations: 0
  }
}

function addDailyRow(totals: AntigravityTotals, row: AntigravityUsageDailyAggregate): void {
  totals.generations += row.eventCount
  totals.inputTokens += row.inputTokens
  totals.cacheReadTokens += row.cachedInputTokens
  totals.cacheWriteTokens += row.cacheWriteTokens
  totals.outputTokens += row.outputTokens
  totals.thinkingOutputTokens += row.reasoningOutputTokens
  totals.totalTokens += row.totalTokens
  totals.costUsd += row.costUsd
  totals.pricedGenerations += row.pricedGenerations
  totals.unpricedGenerations += row.unpricedGenerations
}

export function buildAntigravityUsageSummary(
  state: AntigravityUsagePersistedState,
  scope: AntigravityUsageScope,
  range: AntigravityUsageRange
): AntigravityUsageSummary {
  const daily = scopedAntigravityDaily(state, scope, range)
  const sessions = scopedAntigravitySessions(state, scope, range)
  const totals = emptyTotals()
  const byModel = new Map<string, number>()
  const byProject = new Map<string, number>()
  for (const row of daily) {
    addDailyRow(totals, row)
    const modelLabel = row.model ?? 'Unknown model'
    byModel.set(modelLabel, (byModel.get(modelLabel) ?? 0) + row.totalTokens)
    byProject.set(row.projectLabel, (byProject.get(row.projectLabel) ?? 0) + row.totalTokens)
  }
  return {
    scope,
    range,
    sessions: sessions.length,
    generations: totals.generations,
    inputTokens: totals.inputTokens,
    cacheReadTokens: totals.cacheReadTokens,
    cacheWriteTokens: totals.cacheWriteTokens,
    outputTokens: totals.outputTokens,
    thinkingOutputTokens: totals.thinkingOutputTokens,
    totalTokens: totals.totalTokens,
    estimatedCostUsd: totals.pricedGenerations > 0 ? totals.costUsd : null,
    costSource: resolveAntigravityCostSource(totals),
    hasUnpricedModels: totals.unpricedGenerations > 0,
    topModel: highestUsageKey(byModel),
    topProject: highestUsageKey(byProject),
    hasAnyAntigravityData: sessions.length > 0 || daily.length > 0
  }
}

export function buildAntigravityUsageDaily(
  state: AntigravityUsagePersistedState,
  scope: AntigravityUsageScope,
  range: AntigravityUsageRange
): AntigravityUsageDailyPoint[] {
  const byDay = new Map<string, AntigravityUsageDailyPoint>()
  for (const row of scopedAntigravityDaily(state, scope, range)) {
    const existing = byDay.get(row.day) ?? {
      day: row.day,
      inputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      thinkingOutputTokens: 0,
      totalTokens: 0
    }
    existing.inputTokens += row.inputTokens
    existing.cacheReadTokens += row.cachedInputTokens
    existing.cacheWriteTokens += row.cacheWriteTokens
    existing.outputTokens += row.outputTokens
    existing.thinkingOutputTokens += row.reasoningOutputTokens
    existing.totalTokens += row.totalTokens
    byDay.set(row.day, existing)
  }
  return [...byDay.values()].sort((left, right) => left.day.localeCompare(right.day))
}

/** Which sessions touched each breakdown key, deduped per session. */
function countSessionsPerKey(
  sessions: readonly AntigravityUsageSession[],
  scope: AntigravityUsageScope,
  kind: AntigravityUsageBreakdownKind,
  rows: Map<string, AntigravityUsageBreakdownRow>
): void {
  for (const session of sessions) {
    const keys =
      kind === 'model'
        ? session.modelBreakdown.map((entry) => entry.modelKey)
        : session.locationBreakdown
            .filter((entry) => scope === 'all' || entry.worktreeId !== null)
            .map((entry) => entry.locationKey)
    for (const key of new Set(keys)) {
      const row = rows.get(key)
      if (row) {
        row.sessions++
      }
    }
  }
}

export function buildAntigravityUsageBreakdown(
  state: AntigravityUsagePersistedState,
  scope: AntigravityUsageScope,
  range: AntigravityUsageRange,
  kind: AntigravityUsageBreakdownKind
): AntigravityUsageBreakdownRow[] {
  const rows = new Map<string, AntigravityUsageBreakdownRow>()
  const metricsByKey = new Map<string, AntigravityUsageMetric>()
  const daily = scopedAntigravityDaily(state, scope, range)
  if (daily.length === 0) {
    return []
  }
  for (const dailyRow of daily) {
    const key = kind === 'model' ? (dailyRow.model ?? 'unknown') : dailyRow.projectKey
    const label = kind === 'model' ? (dailyRow.model ?? 'Unknown model') : dailyRow.projectLabel
    const existing = rows.get(key) ?? {
      key,
      label,
      sessions: 0,
      generations: 0,
      inputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      thinkingOutputTokens: 0,
      totalTokens: 0,
      estimatedCostUsd: null,
      costSource: 'unknown' as const
    }
    existing.generations += dailyRow.eventCount
    existing.inputTokens += dailyRow.inputTokens
    existing.cacheReadTokens += dailyRow.cachedInputTokens
    existing.cacheWriteTokens += dailyRow.cacheWriteTokens
    existing.outputTokens += dailyRow.outputTokens
    existing.thinkingOutputTokens += dailyRow.reasoningOutputTokens
    existing.totalTokens += dailyRow.totalTokens
    rows.set(key, existing)
    const metric = metricsByKey.get(key) ?? {
      cacheWriteTokens: 0,
      costUsd: 0,
      pricedGenerations: 0,
      unpricedGenerations: 0
    }
    metric.cacheWriteTokens += dailyRow.cacheWriteTokens
    metric.costUsd += dailyRow.costUsd
    metric.pricedGenerations += dailyRow.pricedGenerations
    metric.unpricedGenerations += dailyRow.unpricedGenerations
    metricsByKey.set(key, metric)
  }
  countSessionsPerKey(scopedAntigravitySessions(state, scope, range), scope, kind, rows)
  for (const row of rows.values()) {
    const metric = metricsByKey.get(row.key)
    if (!metric) {
      continue
    }
    row.costSource = resolveAntigravityCostSource(metric)
    row.estimatedCostUsd = metric.pricedGenerations > 0 ? metric.costUsd : null
  }
  return [...rows.values()].sort((left, right) => right.totalTokens - left.totalTokens)
}

export function buildAntigravityUsageRecentSessions(
  state: AntigravityUsagePersistedState,
  scope: AntigravityUsageScope,
  range: AntigravityUsageRange,
  limit = 10
): AntigravityUsageSessionRow[] {
  return scopedAntigravitySessions(state, scope, range)
    .slice(0, limit)
    .map((session) => {
      const locations = session.locationBreakdown.filter(
        (entry) => scope === 'all' || entry.worktreeId !== null
      )
      const scoped = locations.length > 0 ? locations : session.locationBreakdown
      let cacheWriteTokens = 0
      let costUsd = 0
      let pricedGenerations = 0
      for (const entry of scoped) {
        cacheWriteTokens += entry.cacheWriteTokens
        costUsd += entry.costUsd
        pricedGenerations += entry.pricedGenerations
      }
      return {
        sessionId: session.sessionId,
        lastActiveAt: session.lastTimestamp,
        durationMinutes: Math.max(
          0,
          Math.round(
            (new Date(session.lastTimestamp).getTime() -
              new Date(session.firstTimestamp).getTime()) /
              60_000
          )
        ),
        projectLabel:
          scoped.length > 1
            ? 'Multiple locations'
            : (scoped[0]?.projectLabel ?? session.primaryProjectLabel),
        model: session.primaryModel,
        generations: session.eventCount,
        inputTokens: session.totalInputTokens,
        cacheReadTokens: session.totalCachedInputTokens,
        cacheWriteTokens,
        outputTokens: session.totalOutputTokens,
        thinkingOutputTokens: session.totalReasoningOutputTokens,
        totalTokens: session.totalTokens,
        estimatedCostUsd: pricedGenerations > 0 ? costUsd : null
      }
    })
}

