import { describe, expect, it } from 'vitest'
import type {
  AutoEvolveCockpitStats,
  AutoEvolveCockpitWindow
} from '../../../../shared/auto-evolve-center-types'
import {
  aggregateMorningCockpit,
  cockpitAnomaly,
  cockpitDeltas,
  cockpitFailureRate,
  cockpitLeadSummary,
  cockpitProjectRows,
  cockpitSparklinePoints,
  cockpitZeroTouchRate
} from './auto-evolve-morning-cockpit'

function window(overrides: Partial<AutoEvolveCockpitWindow> = {}): AutoEvolveCockpitWindow {
  return {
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
    ...overrides
  }
}

function stats(overrides: Partial<AutoEvolveCockpitStats> = {}): AutoEvolveCockpitStats {
  return {
    generatedAt: 1000,
    day: window(),
    week: window(),
    daily: [],
    topFailures: [],
    attention: { count: 0, longestWaitMs: null, overdueCount: 0, overdue: [] },
    ...overrides
  }
}

describe('aggregateMorningCockpit', () => {
  it('returns null when no report carries cockpit stats', () => {
    expect(aggregateMorningCockpit([{ repo: 'r', project: 'p' }])).toBeNull()
    expect(aggregateMorningCockpit([])).toBeNull()
  })

  it('merges counts and lead samples across project-filtered reports', () => {
    const aggregate = aggregateMorningCockpit([
      {
        repo: 'a',
        project: 'A',
                cockpit: stats({
          day: window({ delivered: 2, ended: 4, failed: 1, leadTimes: [1000, 3000] }),
          week: window({ delivered: 10, ended: 20, failed: 2, leadTimes: [1000] })
        })
      },
      {
        repo: 'b',
        project: 'B',
                cockpit: stats({
          day: window({ delivered: 1, ended: 2, failed: 1, leadTimes: [5000] }),
          week: window({ delivered: 4, ended: 8, failed: 1, leadTimes: [2000] })
        })
      }
    ])
    expect(aggregate?.day.delivered).toBe(3)
    expect(aggregate?.day.ended).toBe(6)
    expect(aggregate?.day.failed).toBe(2)
    expect(aggregate?.day.leadTimes).toEqual([1000, 3000, 5000])
    expect(aggregate?.day.lead.p50Ms).toBe(3000)
    expect(aggregate?.day.lead.p90Ms).toBe(5000)
    expect(aggregate?.week.delivered).toBe(14)
  })

  it('merges top failure codes and attention waits', () => {
    const aggregate = aggregateMorningCockpit([
      {
        repo: 'a',
        project: 'A',
                cockpit: stats({
          topFailures: [
            { code: 'boom', count: 2, issue: 1, taskKey: 'k1' },
            { code: 'zap', count: 1, issue: 2, taskKey: 'k2' }
          ],
          attention: {
            count: 1,
            longestWaitMs: 1000,
            overdueCount: 1,
            overdue: [{ taskKey: 'k9', issue: 9, waitedMs: 5000 }]
          }
        })
      },
      {
        repo: 'b',
        project: 'B',
                cockpit: stats({
          topFailures: [{ code: 'boom', count: 3, issue: 3, taskKey: 'k3' }],
          attention: {
            count: 2,
            longestWaitMs: 9000,
            overdueCount: 1,
            overdue: [{ taskKey: 'k8', issue: 8, waitedMs: 7000 }]
          }
        })
      }
    ])
    expect(aggregate?.topFailures[0]).toMatchObject({ code: 'boom', count: 5 })
    expect(aggregate?.attention.count).toBe(3)
    expect(aggregate?.attention.longestWaitMs).toBe(9000)
    expect(aggregate?.attention.overdueCount).toBe(2)
    expect(aggregate?.attention.overdue[0]?.waitedMs).toBe(7000)
  })
})

describe('cockpitProjectRows', () => {
  it('keeps per-repo rows with their own windows', () => {
    const rows = cockpitProjectRows([
      {
        repo: 'a',
        project: 'A',
                cockpit: stats({
          day: window({ delivered: 1 }),
          week: window({ delivered: 7 }),
          attention: { count: 1, longestWaitMs: 60000, overdueCount: 0, overdue: [] }
        })
      },
      { repo: 'no-stats', project: 'N' }
    ])
    expect(rows).toHaveLength(1)
    expect(rows[0]?.repo).toBe('a')
    expect(rows[0]?.day.delivered).toBe(1)
    expect(rows[0]?.week.delivered).toBe(7)
    expect(rows[0]?.longestWaitMs).toBe(60000)
  })
})

describe('rates and deltas', () => {
  it('failure rate is null on an empty window, never a guessed 0%', () => {
    expect(cockpitFailureRate(window())).toBeNull()
    expect(cockpitFailureRate(window({ ended: 4, failed: 1 }))).toBe(0.25)
  })

  it('zero-touch rate uses delivered as denominator like the markdown', () => {
    const rate = cockpitZeroTouchRate(
      window({ delivered: 4, zeroTouch: 2, assisted: 1, unknownTouch: 1 })
    )
    expect(rate.rate).toBe(0.5)
    expect(rate.known).toBe(3)
    expect(rate.unknown).toBe(1)
    expect(cockpitZeroTouchRate(window()).rate).toBeNull()
  })

  it('lead summary computes p50/mean/p90 over raw samples', () => {
    const lead = cockpitLeadSummary([100, 200, 300, 400])
    // Nearest-rank, same convention as the backend _percentile.
    expect(lead.p50Ms).toBe(300)
    expect(lead.meanMs).toBe(250)
    expect(lead.p90Ms).toBe(400)
    expect(lead.n).toBe(4)
    expect(cockpitLeadSummary([]).p50Ms).toBeNull()
  })

  it('deltas compare the 24h window against the 7d daily baseline', () => {
    const day = window({ delivered: 6, ended: 9, failed: 2, zeroTouch: 4, assisted: 2, leadTimes: [600000] })
    const week = window({ delivered: 33, ended: 41, failed: 5, zeroTouch: 20, assisted: 13, leadTimes: [900000] })
    const aggregateDay = { ...day, lead: cockpitLeadSummary(day.leadTimes) }
    const aggregateWeek = { ...week, lead: cockpitLeadSummary(week.leadTimes) }
    const deltas = cockpitDeltas(aggregateDay, aggregateWeek)
    // 6 vs 33/7≈4.7 → +28%
    expect(deltas.throughput.value).toBeCloseTo((6 - 33 / 7) / (33 / 7))
    // failure: 2/9≈22.2% vs 5/41≈12.2% → +10pp
    expect(deltas.failureRate.value).toBeCloseTo(((2 / 9) - (5 / 41)) * 100, 5)
    // zero-touch: 4/6≈66.7% vs 20/33≈60.6% → +6pp
    expect(deltas.zeroTouch.value).toBeCloseTo(((4 / 6) - (20 / 33)) * 100, 5)
    // lead p50: 10m vs 15m → -5m
    expect(deltas.lead.value).toBe(600000 - 900000)
  })

  it('deltas are null when the baseline has no samples', () => {
    const empty = { ...window(), lead: cockpitLeadSummary([]) }
    const deltas = cockpitDeltas(empty, empty)
    expect(deltas.throughput.value).toBeNull()
    expect(deltas.failureRate.value).toBeNull()
    expect(deltas.zeroTouch.value).toBeNull()
    expect(deltas.lead.value).toBeNull()
  })
})

describe('cockpitAnomaly', () => {
  const base = stats()
  function aggregateWith(day: AutoEvolveCockpitWindow, attention = base.attention) {
    const merged = aggregateMorningCockpit([
      { repo: 'a', project: 'A', cockpit: stats({ day, attention }) }
    ])
    if (!merged) {
      throw new Error('expected aggregate')
    }
    return merged
  }

  it('stays hidden under the failure threshold with no overdue waits', () => {
    const aggregate = aggregateWith(window({ ended: 10, failed: 1 }))
    expect(cockpitAnomaly(aggregate)).toEqual({ failureRateHigh: false, overdueWaits: false })
  })

  it('flags failure rate above 15% and overdue decision waits', () => {
    const aggregate = aggregateWith(window({ ended: 10, failed: 2 }))
    expect(cockpitAnomaly(aggregate).failureRateHigh).toBe(true)
    const overdue = aggregateWith(window(), {
      count: 1,
      longestWaitMs: 13 * 3600_000,
      overdueCount: 1,
      overdue: [{ taskKey: 'k', issue: 1, waitedMs: 13 * 3600_000 }]
    })
    expect(cockpitAnomaly(overdue).overdueWaits).toBe(true)
  })
})

describe('cockpitSparklinePoints', () => {
  it('returns no segments for an empty or all-null series', () => {
    expect(cockpitSparklinePoints([])).toEqual([])
    expect(cockpitSparklinePoints([null, null])).toEqual([])
  })

  it('breaks the line at null samples instead of faking a trend', () => {
    const segments = cockpitSparklinePoints([1, 2, null, 4])
    expect(segments).toHaveLength(2)
    expect(segments[0]?.split(' ')).toHaveLength(2)
    expect(segments[1]?.split(' ')).toHaveLength(1)
  })
})
