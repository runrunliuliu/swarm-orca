import { describe, expect, it } from 'vitest'
import { computeEffectiveDurationMs } from './agent-quota-activity-schedule'
import { rankCandidates } from './agent-quota-ranker'
import type {
  AgentCandidateConfig,
  PoolRuntimeSnapshot,
  QuotaActivityScheduleConfig,
  QuotaPoolConfig
} from './agent-quota-routing-types'

// Asia/Singapore (UTC+8, no DST): weekdays 09:00-23:00 weigh 1.0,
// Sat/Sun active hours 0.45, every other hour 0.2.
const SCHEDULE: QuotaActivityScheduleConfig = {
  timeZone: 'Asia/Singapore',
  weekdayActiveStart: '09:00',
  weekdayActiveEnd: '23:00',
  weekendWeight: 0.45,
  offHoursWeight: 0.2
}

const HOUR_MS = 3_600_000

function makePool(
  overrides: Partial<QuotaPoolConfig> & Pick<QuotaPoolConfig, 'poolId'>
): QuotaPoolConfig {
  return {
    label: overrides.poolId,
    kind: 'window' as const,
    costTier: 'subscription' as const,
    maxConcurrency: 2,
    defaultCooldownSec: 120,
    ...overrides
  }
}

function makeCandidate(
  overrides: Partial<AgentCandidateConfig> &
    Pick<AgentCandidateConfig, 'candidateId' | 'agent' | 'poolId'>
): AgentCandidateConfig {
  return {
    profile: 'default',
    enabled: true,
    allowedTaskTiers: ['light', 'standard', 'heavy'],
    taskAffinity: { light: 80, standard: 80, heavy: 80 },
    ...overrides
  }
}

function makeSnapshot(
  overrides: Partial<PoolRuntimeSnapshot> & Pick<PoolRuntimeSnapshot, 'poolId'>
): PoolRuntimeSnapshot {
  return {
    observedAt: 0,
    source: 'live_quota',
    isStale: false,
    primaryWindow: null,
    secondaryWindow: null,
    localBudgetUsedPercent: null,
    activeInFlight: 0,
    cooldownUntil: null,
    cooldownReason: null,
    recentErrorCount: 0,
    ...overrides
  }
}

describe('computeEffectiveDurationMs', () => {
  it('weights a full weekday as 14h active + 10h off-hours', () => {
    // Monday 2026-12-14 00:00 SGT = 2026-12-13 16:00 UTC.
    const start = Date.UTC(2026, 11, 13, 16, 0)
    const effective = computeEffectiveDurationMs(start, start + 24 * HOUR_MS, SCHEDULE)
    expect(effective).toBeCloseTo((14 + 10 * 0.2) * HOUR_MS, 3)
  })

  it('weights a full weekend day with weekendWeight inside the active window', () => {
    // Saturday 2026-12-19 00:00 SGT.
    const start = Date.UTC(2026, 11, 18, 16, 0)
    const effective = computeEffectiveDurationMs(start, start + 24 * HOUR_MS, SCHEDULE)
    expect(effective).toBeCloseTo((14 * 0.45 + 10 * 0.2) * HOUR_MS, 3)
  })

  it('integrates partial spans across weekday, night and weekend boundaries', () => {
    // Friday 2026-12-18 22:00 SGT -> Sunday 12:00 SGT = 759 effective minutes.
    const start = Date.UTC(2026, 11, 18, 14, 0)
    const end = start + 38 * HOUR_MS
    const effective = computeEffectiveDurationMs(start, end, SCHEDULE)
    expect(effective / 60_000).toBeCloseTo(759, 0)
  })

  it('stays finite and below wall clock across DST transitions', () => {
    const dst: QuotaActivityScheduleConfig = {
      ...SCHEDULE,
      timeZone: 'America/New_York'
    }
    // 2026-03-08 is the US spring-forward Sunday.
    const start = Date.UTC(2026, 2, 1, 5, 0)
    const wall = 14 * 24 * HOUR_MS
    const effective = computeEffectiveDurationMs(start, start + wall, dst)
    expect(Number.isFinite(effective)).toBe(true)
    expect(effective).toBeGreaterThan(0)
    expect(effective).toBeLessThanOrEqual(wall)
  })
})

describe('advisory activity schedule (issue #350)', () => {
  // Friday 2026-12-18 22:00 SGT; a 7d window resetting Sunday 12:00 SGT.
  const FRI_NOW = Date.UTC(2026, 11, 18, 14, 0)
  const WEEKLY_REMAINING_MS = 38 * HOUR_MS

  function weeklySnapshot(now: number, usedPercent = 30): PoolRuntimeSnapshot {
    return makeSnapshot({
      poolId: 'plan',
      observedAt: now,
      primaryWindow: {
        observedAt: now,
        usedPercent,
        windowMinutes: 10080,
        resetsAt: now + WEEKLY_REMAINING_MS
      }
    })
  }

  function rank(
    now: number,
    schedule?: QuotaActivityScheduleConfig,
    mode: 'advisory' | 'auto' = 'advisory'
  ) {
    return rankCandidates({
      now,
      mode,
      ...(schedule ? { activitySchedule: schedule } : {}),
      pools: [makePool({ poolId: 'plan' })],
      candidates: [makeCandidate({ candidateId: 'codex:default', agent: 'codex', poolId: 'plan' })],
      poolSnapshots: { plan: weeklySnapshot(now) }
    })
  }

  it('lifts the urgency bonus and triggers P0 on Friday night but not on Tuesday afternoon', () => {
    const fridayWall = rank(FRI_NOW)
    const fridayActive = rank(FRI_NOW, SCHEDULE)
    const fridayWallEntry = fridayWall.rankedCandidates[0]
    const fridayActiveEntry = fridayActive.rankedCandidates[0]

    expect(fridayActiveEntry.breakdown!.resetUrgencyBonus).toBeGreaterThan(
      fridayWallEntry.breakdown!.resetUrgencyBonus
    )
    // Wall clock sees 38h > 24h so no rescue; 759 effective minutes <= 840 does.
    expect(fridayWallEntry.priority?.level).toBe('P1')
    expect(fridayActiveEntry.priority).toMatchObject({ level: 'P0', windowMinutes: 10080 })

    // Tuesday 2026-12-15 14:00 SGT with the same 1d14h wall remaining:
    // ~1560 effective minutes stays above the 840-minute rescue threshold.
    const TUE_NOW = Date.UTC(2026, 11, 15, 6, 0)
    const tuesday = rank(TUE_NOW, SCHEDULE)
    const tuesdayEntry = tuesday.rankedCandidates[0]
    expect(tuesdayEntry.priority?.level).not.toBe('P0')
    expect(tuesdayEntry.breakdown!.resetUrgencyBonus).toBeLessThan(
      fridayActiveEntry.breakdown!.resetUrgencyBonus
    )
    // Effective time left is far below wall time left, so the summary explains it.
    expect(tuesdayEntry.summary).toContain('7d resets in 38h')
    expect(tuesdayEntry.summary).toContain('(~26h active)')
  })

  it('keeps earlier-reset pools strictly ahead on a Saturday under nonzero weights', () => {
    const SAT_NOW = Date.UTC(2026, 11, 19, 6, 0) // Saturday 14:00 SGT
    const pools = [makePool({ poolId: 'early' }), makePool({ poolId: 'late' })]
    const candidates = [
      makeCandidate({ candidateId: 'a:early', agent: 'codex', poolId: 'early' }),
      makeCandidate({ candidateId: 'b:late', agent: 'codex', poolId: 'late' })
    ]
    // 48h/72h out both stay above the 840-effective-minute P0 threshold, so the
    // ordering exercises the P1 bonus path rather than the P0 resetsAt tie-break.
    const snapshotFor = (poolId: string, resetsInHours: number) =>
      makeSnapshot({
        poolId,
        observedAt: SAT_NOW,
        primaryWindow: {
          observedAt: SAT_NOW,
          usedPercent: 30,
          windowMinutes: 10080,
          resetsAt: SAT_NOW + resetsInHours * HOUR_MS
        }
      })
    const decision = rankCandidates({
      now: SAT_NOW,
      mode: 'advisory',
      activitySchedule: SCHEDULE,
      pools,
      candidates,
      poolSnapshots: {
        early: snapshotFor('early', 48),
        late: snapshotFor('late', 72)
      }
    })
    const [first, second] = decision.rankedCandidates
    expect(first.candidateId).toBe('a:early')
    expect(second.candidateId).toBe('b:late')
    expect(first.priority?.level).toBe('P1')
    expect(second.priority?.level).toBe('P1')
    expect(first.breakdown!.resetUrgencyBonus).toBeGreaterThan(
      second.breakdown!.resetUrgencyBonus
    )
  })

  it('refuses P0 when custom weights leave no positive lag despite tiny effective minutes', () => {
    // Saturday 2026-12-19 22:00 SGT -> Sunday 21:00 SGT. With weekendWeight 0.05
    // and offHoursWeight 0.01 the remaining ~45 effective minutes pass the 180
    // threshold, but they are ~94% of the window's effective total, so the
    // remaining-quota share (50%) is below the remaining-time share — the
    // positive-lag guard must hold P0 back.
    const NOW = Date.UTC(2026, 11, 19, 14, 0)
    const extreme: QuotaActivityScheduleConfig = {
      ...SCHEDULE,
      weekendWeight: 0.05,
      offHoursWeight: 0.01
    }
    const decision = rankCandidates({
      now: NOW,
      mode: 'advisory',
      activitySchedule: extreme,
      pools: [makePool({ poolId: 'plan' })],
      candidates: [makeCandidate({ candidateId: 'codex:default', agent: 'codex', poolId: 'plan' })],
      poolSnapshots: {
        plan: makeSnapshot({
          poolId: 'plan',
          observedAt: NOW,
          primaryWindow: {
            observedAt: NOW,
            usedPercent: 50,
            windowMinutes: 1440,
            resetsAt: NOW + 23 * HOUR_MS
          }
        })
      }
    })
    const entry = decision.rankedCandidates[0]
    expect(entry.eligible).toBe(true)
    expect(entry.priority?.level).not.toBe('P0')
  })

  it('never produces a zero denominator or NaN for overnight 5h/1d windows', () => {
    // Wednesday 2026-12-16 23:30 SGT; both windows sit almost entirely in off-hours.
    const NIGHT_NOW = Date.UTC(2026, 11, 16, 15, 30)
    const decision = rankCandidates({
      now: NIGHT_NOW,
      mode: 'advisory',
      activitySchedule: { ...SCHEDULE, offHoursWeight: 0.01 },
      pools: [makePool({ poolId: 'plan' })],
      candidates: [makeCandidate({ candidateId: 'codex:default', agent: 'codex', poolId: 'plan' })],
      poolSnapshots: {
        plan: makeSnapshot({
          poolId: 'plan',
          observedAt: NIGHT_NOW,
          primaryWindow: {
            observedAt: NIGHT_NOW,
            usedPercent: 50,
            windowMinutes: 300,
            resetsAt: NIGHT_NOW + 4 * HOUR_MS
          },
          secondaryWindow: {
            observedAt: NIGHT_NOW,
            usedPercent: 50,
            windowMinutes: 1440,
            resetsAt: NIGHT_NOW + 5 * HOUR_MS
          }
        })
      }
    })
    const entry = decision.rankedCandidates[0]
    expect(entry.eligible).toBe(true)
    for (const value of Object.values(entry.breakdown!)) {
      expect(Number.isFinite(value)).toBe(true)
    }
    expect(entry.summary).not.toContain('NaN')
  })

  it('scores auto mode identically with and without the schedule', () => {
    const withoutSchedule = rank(FRI_NOW, undefined, 'auto')
    const withSchedule = rank(FRI_NOW, SCHEDULE, 'auto')
    expect(withSchedule.rankedCandidates).toEqual(withoutSchedule.rankedCandidates)
    expect(withSchedule.selectedCandidateId).toBe(withoutSchedule.selectedCandidateId)
  })

  it('is a no-op when the schedule is absent', () => {
    const plain = rank(FRI_NOW)
    const explicitUndefined = rankCandidates({
      now: FRI_NOW,
      mode: 'advisory',
      activitySchedule: undefined,
      pools: [makePool({ poolId: 'plan' })],
      candidates: [makeCandidate({ candidateId: 'codex:default', agent: 'codex', poolId: 'plan' })],
      poolSnapshots: { plan: weeklySnapshot(FRI_NOW) }
    })
    expect(explicitUndefined.rankedCandidates).toEqual(plain.rankedCandidates)
  })
})
