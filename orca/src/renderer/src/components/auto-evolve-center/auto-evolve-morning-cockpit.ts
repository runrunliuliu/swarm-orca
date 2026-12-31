import type {
  AutoEvolveCockpitAttention,
  AutoEvolveCockpitDay,
  AutoEvolveCockpitStats,
  AutoEvolveCockpitWindow
} from '../../../../shared/auto-evolve-center-types'

/** Morning-report cockpit model (#783, design-21): aggregates the per-repo
 *  `cockpit` payloads the backend attaches to each report entry into one
 *  summary (honouring the already project-filtered report list) plus per-project
 *  rows, deltas against the 7d baseline and anomaly detection. All percentages
 *  keep their raw numerator/denominator; empty samples degrade to null, never
 *  a guessed number. */

export const COCKPIT_FAILURE_RATE_THRESHOLD = 0.15
export const COCKPIT_OVERDUE_WAIT_MS = 12 * 60 * 60 * 1000

export type CockpitWindowAggregate = AutoEvolveCockpitWindow & {
  /** p50/mean/p90 over the merged leadTimes samples. */
  lead: { p50Ms: number | null; meanMs: number | null; p90Ms: number | null; n: number }
}

export type CockpitAggregate = {
  generatedAt: number
  day: CockpitWindowAggregate
  week: CockpitWindowAggregate
  daily: AutoEvolveCockpitDay[]
  topFailures: { code: string; count: number; issue: number | null; taskKey: string | null }[]
  attention: AutoEvolveCockpitAttention
}

export type CockpitProjectRow = {
  repo: string
  project: string
  day: CockpitWindowAggregate
  week: CockpitWindowAggregate
  attentionCount: number
  longestWaitMs: number | null
  overdueCount: number
}

function percentile(sorted: readonly number[], q: number): number | null {
  if (sorted.length === 0) {
    return null
  }
  const index = Math.min(sorted.length - 1, Math.max(0, Math.round(q * (sorted.length - 1))))
  return sorted[index] ?? null
}

export function cockpitLeadSummary(leadTimes: readonly number[]): CockpitWindowAggregate['lead'] {
  const sorted = [...leadTimes].sort((a, b) => a - b)
  return {
    p50Ms: percentile(sorted, 0.5),
    meanMs: sorted.length > 0 ? sorted.reduce((a, b) => a + b, 0) / sorted.length : null,
    p90Ms: percentile(sorted, 0.9),
    n: sorted.length
  }
}

function aggregateWindow(windows: readonly AutoEvolveCockpitWindow[]): CockpitWindowAggregate {
  const merged: CockpitWindowAggregate = {
    delivered: 0,
    merged: 0,
    ended: 0,
    failed: 0,
    cancelled: 0,
    takeover: 0,
    zeroTouch: 0,
    assisted: 0,
    unknownTouch: 0,
    leadTimes: [],
    lead: { p50Ms: null, meanMs: null, p90Ms: null, n: 0 }
  }
  for (const window of windows) {
    merged.delivered += window.delivered
    merged.merged += window.merged
    merged.ended += window.ended
    merged.failed += window.failed
    merged.cancelled += window.cancelled
    merged.takeover += window.takeover
    merged.zeroTouch += window.zeroTouch
    merged.assisted += window.assisted
    merged.unknownTouch += window.unknownTouch
    merged.leadTimes.push(...window.leadTimes)
  }
  merged.lead = cockpitLeadSummary(merged.leadTimes)
  return merged
}

function aggregateDaily(days: readonly AutoEvolveCockpitDay[][]): AutoEvolveCockpitDay[] {
  const length = Math.max(0, ...days.map((list) => list.length))
  const out: AutoEvolveCockpitDay[] = []
  for (let index = 0; index < length; index += 1) {
    const bucket: AutoEvolveCockpitDay = {
      delivered: 0,
      ended: 0,
      failed: 0,
      zeroTouch: 0,
      lead: { p50Ms: null, meanMs: null, p90Ms: null, n: 0 }
    }
    const leadTimes: number[] = []
    for (const list of days) {
      const day = list[index]
      if (!day) {
        continue
      }
      bucket.delivered += day.delivered
      bucket.ended += day.ended
      bucket.failed += day.failed
      bucket.zeroTouch += day.zeroTouch
      if (day.lead.p50Ms !== null) {
        leadTimes.push(day.lead.p50Ms)
      }
    }
    bucket.lead = {
      p50Ms: percentile([...leadTimes].sort((a, b) => a - b), 0.5),
      meanMs: null,
      p90Ms: null,
      n: leadTimes.length
    }
    out.push(bucket)
  }
  return out
}

/** Merge every report cockpit into the aggregate the cockpit strip shows.
 *  `reports` is the project-filtered list, so the aggregate already honours
 *  the global project selection. Returns null when no report carries stats. */
export function aggregateMorningCockpit(
  reports: readonly { repo: string; project: string; cockpit?: AutoEvolveCockpitStats }[]
): CockpitAggregate | null {
  const stats = reports.filter(
    (report): report is typeof report & { cockpit: AutoEvolveCockpitStats } =>
      report.cockpit !== undefined
  )
  if (stats.length === 0) {
    return null
  }
  const failures = new Map<string, CockpitAggregate['topFailures'][number]>()
  const overdue: CockpitAggregate['attention']['overdue'] = []
  let attentionCount = 0
  let overdueCount = 0
  let longestWaitMs: number | null = null
  for (const report of stats) {
    for (const failure of report.cockpit.topFailures) {
      const key = failure.code
      const existing = failures.get(key)
      if (existing) {
        existing.count += failure.count
      } else {
        failures.set(key, { ...failure })
      }
    }
    const attention = report.cockpit.attention
    attentionCount += attention.count
    overdueCount += attention.overdueCount
    if (attention.longestWaitMs !== null) {
      longestWaitMs =
        longestWaitMs === null ? attention.longestWaitMs : Math.max(longestWaitMs, attention.longestWaitMs)
    }
    overdue.push(...attention.overdue)
  }
  overdue.sort((a, b) => b.waitedMs - a.waitedMs)
  const generatedAt = Math.max(...stats.map((report) => report.cockpit.generatedAt))
  return {
    generatedAt,
    day: aggregateWindow(stats.map((report) => report.cockpit.day)),
    week: aggregateWindow(stats.map((report) => report.cockpit.week)),
    daily: aggregateDaily(stats.map((report) => report.cockpit.daily)),
    topFailures: [...failures.values()].sort((a, b) => b.count - a.count || a.code.localeCompare(b.code)),
    attention: {
      count: attentionCount,
      longestWaitMs,
      overdueCount,
      overdue: overdue.slice(0, 5)
    }
  }
}

export function cockpitProjectRows(
  reports: readonly { repo: string; project: string; cockpit?: AutoEvolveCockpitStats }[]
): CockpitProjectRow[] {
  return reports
    .filter(
      (report): report is typeof report & { cockpit: AutoEvolveCockpitStats } =>
        report.cockpit !== undefined
    )
    .map((report) => ({
      repo: report.repo,
      project: report.project || report.repo,
      day: aggregateWindow([report.cockpit.day]),
      week: aggregateWindow([report.cockpit.week]),
      attentionCount: report.cockpit.attention.count,
      longestWaitMs: report.cockpit.attention.longestWaitMs,
      overdueCount: report.cockpit.attention.overdueCount
    }))
}

/** Failure rate as a 0-1 ratio, or null when the window ended nothing. */
export function cockpitFailureRate(window: Pick<AutoEvolveCockpitWindow, 'failed' | 'ended'>): number | null {
  return window.ended > 0 ? window.failed / window.ended : null
}

/** Zero-touch share over all delivered attempts — the same denominator the
 *  morning-report Markdown uses, so UI and report never disagree. Attempts
 *  without a recorded intervention count stay in the denominator and are
 *  surfaced separately via `known`/`unknown` footnotes. */
export function cockpitZeroTouchRate(
  window: Pick<
    AutoEvolveCockpitWindow,
    'delivered' | 'zeroTouch' | 'assisted' | 'unknownTouch'
  >
): { rate: number | null; known: number; unknown: number } {
  const known = window.zeroTouch + window.assisted
  return {
    rate: window.delivered > 0 ? window.zeroTouch / window.delivered : null,
    known,
    unknown: window.unknownTouch
  }
}

export type CockpitDelta = {
  /** Signed relative change for throughput, or percentage-point delta for rates. */
  kind: 'ratio' | 'points' | 'duration'
  /** Positive means "more/better" for throughput & zero-touch; for failure rate
   *  and lead time the caller inverts the colour, not the sign. */
  value: number | null
}

export type CockpitDeltas = {
  throughput: CockpitDelta
  failureRate: CockpitDelta
  zeroTouch: CockpitDelta
  lead: CockpitDelta
}

/** Day-vs-7d-baseline deltas for the four cockpit KPI chips. Baselines with
 *  no samples yield null deltas — the chip hides rather than guessing. */
export function cockpitDeltas(day: CockpitWindowAggregate, week: CockpitWindowAggregate): CockpitDeltas {
  const weekDailyDelivered = week.delivered / 7
  const throughput =
    weekDailyDelivered > 0 ? (day.delivered - weekDailyDelivered) / weekDailyDelivered : null
  const dayFail = cockpitFailureRate(day)
  const weekFail = cockpitFailureRate(week)
  const failureRate =
    dayFail !== null && weekFail !== null ? (dayFail - weekFail) * 100 : null
  const dayTouch = cockpitZeroTouchRate(day).rate
  const weekTouch = cockpitZeroTouchRate(week).rate
  const zeroTouch =
    dayTouch !== null && weekTouch !== null ? (dayTouch - weekTouch) * 100 : null
  const dayLead = cockpitLeadSummary(day.leadTimes).p50Ms
  const weekLead = cockpitLeadSummary(week.leadTimes).p50Ms
  const lead =
    dayLead !== null && weekLead !== null && weekLead > 0 ? dayLead - weekLead : null
  return {
    throughput: { kind: 'ratio', value: throughput },
    failureRate: { kind: 'points', value: failureRate },
    zeroTouch: { kind: 'points', value: zeroTouch },
    lead: { kind: 'duration', value: lead }
  }
}

/** The exception-first band shows when the 24h failure rate crosses the
 *  threshold or any decision wait is overdue; otherwise it stays hidden. */
export function cockpitAnomaly(aggregate: CockpitAggregate): {
  failureRateHigh: boolean
  overdueWaits: boolean
} {
  const rate = cockpitFailureRate(aggregate.day)
  return {
    failureRateHigh: rate !== null && rate > COCKPIT_FAILURE_RATE_THRESHOLD,
    overdueWaits: aggregate.attention.overdueCount > 0
  }
}

/** SVG polyline point string for a 60×20 sparkline; null samples break the
 *  line into separate segments so gaps never fake a trend. */
export function cockpitSparklinePoints(
  values: readonly (number | null)[],
  width = 60,
  height = 20
): string[] {
  const known = values.filter((value): value is number => value !== null && Number.isFinite(value))
  if (known.length === 0) {
    return []
  }
  const min = Math.min(...known)
  const max = Math.max(...known)
  const span = max - min || 1
  const step = values.length > 1 ? width / (values.length - 1) : 0
  const segments: string[] = []
  let current: string[] = []
  values.forEach((value, index) => {
    if (value === null || !Number.isFinite(value)) {
      if (current.length > 0) {
        segments.push(current.join(' '))
        current = []
      }
      return
    }
    const x = (index * step).toFixed(1)
    const y = (height - 2 - ((value - min) / span) * (height - 4)).toFixed(1)
    current.push(`${x},${y}`)
  })
  if (current.length > 0) {
    segments.push(current.join(' '))
  }
  return segments
}
