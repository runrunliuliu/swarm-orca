import { describe, expect, it } from 'vitest'
import { rankCandidates } from './agent-quota-ranker'
import type {
  AgentCandidateConfig,
  PoolRuntimeSnapshot,
  QuotaActivityScheduleConfig,
  QuotaPoolConfig,
  QuotaPoolOffPeakDiscount,
  RoutingDecisionSnapshot,
  RoutingMode
} from './agent-quota-routing-types'

const NOW = 1_800_000_000_000

function makePool(
  overrides: Partial<QuotaPoolConfig> & Pick<QuotaPoolConfig, 'poolId'>
): QuotaPoolConfig {
  return {
    label: overrides.poolId,
    kind: 'window',
    costTier: 'subscription',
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
    observedAt: NOW,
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

describe('advisory pool rescue', () => {
  const daily = {
    observedAt: NOW,
    usedPercent: 10,
    windowMinutes: 1440,
    resetsAt: NOW + 50 * 60_000
  }
  const weekly = {
    observedAt: NOW,
    usedPercent: 50,
    windowMinutes: 10080,
    resetsAt: NOW + 30 * 60_000
  }
  const plan = makeSnapshot({ poolId: 'plan', primaryWindow: daily, secondaryWindow: weekly })
  const free = makeSnapshot({ poolId: 'free', source: 'cooldown_only' })
  const input = {
    now: NOW,
    pools: [
      makePool({ poolId: 'plan' }),
      makePool({ poolId: 'free', kind: 'rate_limit_only', costTier: 'free' })
    ],
    candidates: [
      makeCandidate({ candidateId: 'paid', agent: 'devin', poolId: 'plan' }),
      makeCandidate({ candidateId: 'free', agent: 'pi', poolId: 'free', capabilities: ['code'] })
    ],
    poolSnapshots: { plan, free }
  }

  it('rescues the earlier of two hits without changing the score or auto order', () => {
    const advisory = rankCandidates(input)
    const auto = rankCandidates({ ...input, mode: 'auto' })
    expect(auto.selectedCandidateId).toBe('free')
    expect(advisory.selectedCandidateId).toBe('paid')
    const [first, second] = advisory.rankedCandidates
    expect(first.priority).toMatchObject({
      level: 'P0',
      windowMinutes: 10080,
      resetsAt: weekly.resetsAt,
      effectiveRemainingPercent: 50
    })
    expect(first.breakdown).toEqual(auto.rankedCandidates[1].breakdown)
    expect(second.breakdown?.totalScore).toBeGreaterThan(first.breakdown?.totalScore ?? Infinity)
    const after = { ...input, now: weekly.resetsAt }
    const reset = rankCandidates(after)
    expect(reset.selectedCandidateId).toBe(
      rankCandidates({ ...after, mode: 'auto' }).selectedCandidateId
    )
    expect(reset.rankedCandidates.map((c) => c.priority?.level)).toEqual(['P1', 'P2'])
  })

  it.each([
    [1440, 240, 75],
    [10080, 1440, 80]
  ])('enforces both inclusive thresholds for %i minutes', (windowMinutes, minutes, used) => {
    const boundary = NOW + minutes * 60_000
    const level = (resetsAt: number, usedPercent: number) =>
      rankCandidates({
        ...input,
        pools: [makePool({ poolId: 'free' })],
        candidates: [input.candidates[1]],
        poolSnapshots: {
          free: makeSnapshot({
            poolId: 'free',
            primaryWindow: { observedAt: NOW, windowMinutes, resetsAt, usedPercent }
          })
        }
      }).rankedCandidates[0].priority?.level
    expect(level(boundary, used)).toBe('P0')
    expect(level(boundary + 1, used)).toBe('P1')
    expect(level(boundary, used + 0.01)).toBe('P1')
    expect(level(NOW, used)).toBe('P2')
  })

  it('rescues a 7d pool ahead of a 5h+7d pool whose short window is expiring', () => {
    const pools = [makePool({ poolId: 'expiring_7d' }), makePool({ poolId: 'full_pool' })]
    const candidates = [
      makeCandidate({
        candidateId: 'antigravity:default',
        agent: 'antigravity',
        poolId: 'expiring_7d'
      }),
      makeCandidate({
        candidateId: 'codex:default',
        agent: 'codex',
        poolId: 'full_pool'
      })
    ]
    const rankScenario = (
      hoursLeft: number,
      usedPercent: number,
      mode: 'advisory' | 'auto' = 'advisory'
    ) =>
      rankCandidates({
        now: NOW,
        mode,
        pools,
        candidates,
        poolSnapshots: {
          expiring_7d: makeSnapshot({
            poolId: 'expiring_7d',
            primaryWindow: {
              observedAt: NOW,
              windowMinutes: 10080,
              usedPercent,
              resetsAt: NOW + hoursLeft * 3_600_000
            }
          }),
          full_pool: makeSnapshot({
            poolId: 'full_pool',
            primaryWindow: {
              observedAt: NOW,
              windowMinutes: 300,
              usedPercent: 10,
              resetsAt: NOW + 20 * 60_000
            },
            secondaryWindow: {
              observedAt: NOW,
              windowMinutes: 10080,
              usedPercent: 7,
              resetsAt: NOW + 6 * 24 * 3_600_000
            }
          })
        }
      })

    const rescued = rankScenario(17, 63)
    expect(rescued.selectedCandidateId).toBe('antigravity:default')
    const [first, second] = rescued.rankedCandidates
    expect(first.priority).toMatchObject({
      level: 'P0',
      windowMinutes: 10080,
      effectiveRemainingPercent: 37
    })
    expect(second.breakdown?.quantizedScore).toBeGreaterThan(first.breakdown?.quantizedScore ?? 0)
    expect(second.priority?.level).toBe('P1')
    // P0 suppresses urgencyWindow in summary so UI/CLI priority banners do not duplicate the reset countdown.
    expect(first.summary).not.toContain('7d resets in')

    // Auto mode is unaffected by advisory P0 rescue.
    expect(rankScenario(17, 63, 'auto').selectedCandidateId).toBe('codex:default')

    // Below 20% remaining does not trigger P0.
    const lowQuota = rankScenario(17, 81)
    expect(lowQuota.selectedCandidateId).toBe('codex:default')
    expect(
      lowQuota.rankedCandidates.find((c) => c.candidateId === 'antigravity:default')?.priority
        ?.level
    ).toBe('P1')

    // Outside the 24h rescue window does not trigger P0.
    const outsideWindow = rankScenario(25, 63)
    expect(outsideWindow.selectedCandidateId).toBe('codex:default')
    expect(
      outsideWindow.rankedCandidates.find((c) => c.candidateId === 'antigravity:default')?.priority
        ?.level
    ).toBe('P1')
  })

  it('orders P0 pools by reset before score, then uses the original comparison', () => {
    const select = (resetsAt: number) =>
      rankCandidates({
        ...input,
        pools: [input.pools[0], makePool({ poolId: 'free', costTier: 'free' })],
        poolSnapshots: {
          plan,
          free: makeSnapshot({ poolId: 'free', primaryWindow: { ...daily, resetsAt } })
        }
      }).selectedCandidateId
    expect(select(weekly.resetsAt + 1)).toBe('paid')
    expect(select(weekly.resetsAt)).toBe('free')
    expect(select(weekly.resetsAt - 1)).toBe('free')
  })

  it.each<Partial<PoolRuntimeSnapshot>>([
    { primaryWindow: null },
    { secondaryWindow: null },
    { primaryWindow: { ...daily, resetsAt: null } },
    { primaryWindow: { ...daily, observedAt: NOW - 31 * 60_000 } },
    { secondaryWindow: { ...weekly, observedAt: undefined } },
    { secondaryWindow: { ...weekly, usedPercent: 81 } },
    { isStale: true },
    { source: 'unknown' },
    { source: 'local_budget' },
    { cooldownUntil: NOW + 1 },
    { activeInFlight: 2 },
    { secondaryWindow: { ...weekly, usedPercent: 100 } },
    { observationIsAttributed: false }
  ])('does not promote untrusted, constrained or blocked pools: %j', (patch) => {
    const replay = { ...input, poolSnapshots: { plan: { ...plan, ...patch }, free } }
    const result = rankCandidates(replay)
    expect(result.rankedCandidates.some((c) => c.priority?.level === 'P0')).toBe(false)
    expect(result.selectedCandidateId).toBe(
      rankCandidates({ ...replay, mode: 'auto' }).selectedCandidateId
    )
  })

  it('cannot override a missing capability', () => {
    const result = rankCandidates({ ...input, requiredCapabilities: ['code'] })
    expect(result.selectedCandidateId).toBe('free')
    expect(result.rankedCandidates[1].skipReasons).toEqual(['capability_mismatch'])
  })

  it('orders same-pool candidates by raw affinity when the quantized score ties', () => {
    // Affinity 80 vs 81 differs by 0.25 points (25 * 1/100), which Math.round() collapses onto one
    // quantized point. The alphabetically earlier ID carries the lower affinity, so only the
    // affinity tie-break can make 'zzz' win; the swapped case proves it is not an ID rule.
    const samePool = makePool({ poolId: 'plan' })
    const rank = (affinity: Record<string, number>): RoutingDecisionSnapshot =>
      rankCandidates({
        now: NOW,
        pools: [samePool],
        candidates: ['aaa', 'zzz'].map((candidateId) =>
          makeCandidate({
            candidateId,
            agent: 'devin',
            poolId: 'plan',
            taskAffinity: {
              light: affinity[candidateId],
              standard: affinity[candidateId],
              heavy: affinity[candidateId]
            }
          })
        ),
        poolSnapshots: { plan },
        taskTier: 'standard',
        mode: 'advisory'
      })

    expect(rank({ aaa: 80, zzz: 81 }).selectedCandidateId).toBe('zzz')
    expect(rank({ aaa: 81, zzz: 80 }).selectedCandidateId).toBe('aaa')

    // Both still share one quantized score, so the ordering stays a total order.
    const result = rank({ aaa: 80, zzz: 81 })
    expect(
      new Set(result.rankedCandidates.map((entry) => entry.breakdown?.quantizedScore)).size
    ).toBe(1)
    expect(result.rankedCandidates.map((entry) => entry.candidateId)).toEqual(['zzz', 'aaa'])
  })
})

describe('agent-quota-ranker', () => {
  it('prefers free rate-limit pool over credits pool when both are healthy', () => {
    const pools = [
      makePool({
        poolId: 'free_pool',
        kind: 'rate_limit_only',
        costTier: 'free',
        maxConcurrency: 2
      }),
      makePool({ poolId: 'credits_pool', kind: 'credits', costTier: 'credits', maxConcurrency: 4 })
    ]
    const candidates = [
      makeCandidate({ candidateId: 'pi:credits', agent: 'pi', poolId: 'credits_pool' }),
      makeCandidate({ candidateId: 'codebuddy:free', agent: 'codebuddy', poolId: 'free_pool' })
    ]
    const snapshots = {
      free_pool: makeSnapshot({ poolId: 'free_pool', source: 'cooldown_only', activeInFlight: 0 }),
      credits_pool: makeSnapshot({
        poolId: 'credits_pool',
        source: 'local_budget',
        localBudgetUsedPercent: 10
      })
    }

    const decision = rankCandidates({ pools, candidates, poolSnapshots: snapshots, now: NOW })
    expect(decision.selectedCandidateId).toBe('codebuddy:free')
    expect(decision.rankedCandidates[0].breakdown?.costTierScore).toBe(30)
    expect(decision.rankedCandidates[1].breakdown?.costTierScore).toBe(0)
  })

  it('blocks every candidate sharing a cooled-down pool', () => {
    const pools = [
      makePool({ poolId: 'shared_free', kind: 'rate_limit_only', costTier: 'free' }),
      makePool({ poolId: 'codex_pool', kind: 'window', costTier: 'subscription' })
    ]
    const candidates = [
      makeCandidate({ candidateId: 'codebuddy:free', agent: 'codebuddy', poolId: 'shared_free' }),
      makeCandidate({ candidateId: 'pi:proxy', agent: 'pi', poolId: 'shared_free' }),
      makeCandidate({ candidateId: 'codex:default', agent: 'codex', poolId: 'codex_pool' })
    ]
    const snapshots = {
      shared_free: makeSnapshot({
        poolId: 'shared_free',
        source: 'cooldown_only',
        cooldownUntil: NOW + 60_000,
        cooldownReason: 'manual'
      }),
      codex_pool: makeSnapshot({
        poolId: 'codex_pool',
        source: 'live_quota',
        primaryWindow: { usedPercent: 30, windowMinutes: 300, resetsAt: NOW + 3_600_000 }
      })
    }

    const decision = rankCandidates({ pools, candidates, poolSnapshots: snapshots, now: NOW })
    expect(decision.selectedCandidateId).toBe('codex:default')
    const skipped = decision.rankedCandidates.filter((c) => !c.eligible)
    expect(skipped.map((c) => c.candidateId)).toEqual(['codebuddy:free', 'pi:proxy'])
    for (const entry of skipped) {
      expect(entry.skipReasons).toContain('pool_cooldown')
    }
  })

  it('enforces allowedTaskTiers hard gate so weak free candidates never take heavy tasks', () => {
    const pools = [
      makePool({ poolId: 'free_pool', kind: 'rate_limit_only', costTier: 'free' }),
      makePool({ poolId: 'sub_pool', kind: 'window', costTier: 'subscription' })
    ]
    const candidates = [
      makeCandidate({
        candidateId: 'codebuddy:free',
        agent: 'codebuddy',
        poolId: 'free_pool',
        allowedTaskTiers: ['light', 'standard']
      }),
      makeCandidate({
        candidateId: 'codex:default',
        agent: 'codex',
        poolId: 'sub_pool',
        allowedTaskTiers: ['light', 'standard', 'heavy']
      })
    ]
    const snapshots = {
      free_pool: makeSnapshot({ poolId: 'free_pool', source: 'cooldown_only' }),
      sub_pool: makeSnapshot({
        poolId: 'sub_pool',
        source: 'live_quota',
        primaryWindow: { usedPercent: 50, windowMinutes: 300, resetsAt: NOW + 7_200_000 }
      })
    }

    const decision = rankCandidates({
      pools,
      candidates,
      poolSnapshots: snapshots,
      taskTier: 'heavy',
      now: NOW
    })
    expect(decision.selectedCandidateId).toBe('codex:default')
    const weak = decision.rankedCandidates.find((c) => c.candidateId === 'codebuddy:free')
    expect(weak?.eligible).toBe(false)
    expect(weak?.skipReasons).toContain('task_tier_unsupported')
  })

  it('prioritizes a window pool that resets sooner when remaining quota is comparable', () => {
    const pools = [
      makePool({ poolId: 'pool_soon', kind: 'window', costTier: 'subscription' }),
      makePool({ poolId: 'pool_later', kind: 'window', costTier: 'subscription' })
    ]
    const candidates = [
      makeCandidate({ candidateId: 'agent:later', agent: 'codex', poolId: 'pool_later' }),
      makeCandidate({ candidateId: 'agent:soon', agent: 'antigravity', poolId: 'pool_soon' })
    ]
    const snapshots = {
      pool_soon: makeSnapshot({
        poolId: 'pool_soon',
        primaryWindow: { usedPercent: 40, windowMinutes: 300, resetsAt: NOW + 30 * 60_000 }
      }),
      pool_later: makeSnapshot({
        poolId: 'pool_later',
        primaryWindow: { usedPercent: 40, windowMinutes: 300, resetsAt: NOW + 270 * 60_000 }
      })
    }

    const decision = rankCandidates({ pools, candidates, poolSnapshots: snapshots, now: NOW })
    expect(decision.selectedCandidateId).toBe('agent:soon')
    const soonBonus = decision.rankedCandidates[0].breakdown?.resetUrgencyBonus ?? 0
    const laterBonus = decision.rankedCandidates[1].breakdown?.resetUrgencyBonus ?? 0
    expect(soonBonus).toBeGreaterThan(laterBonus)
  })

  it('does not double-penalize concurrency on rate_limit_only pools', () => {
    const pools = [
      makePool({ poolId: 'rl_pool', kind: 'rate_limit_only', costTier: 'free', maxConcurrency: 4 })
    ]
    const candidates = [
      makeCandidate({ candidateId: 'codebuddy:free', agent: 'codebuddy', poolId: 'rl_pool' })
    ]
    const idleDecision = rankCandidates({
      pools,
      candidates,
      poolSnapshots: {
        rl_pool: makeSnapshot({ poolId: 'rl_pool', source: 'cooldown_only', activeInFlight: 0 })
      },
      now: NOW
    })
    const busyDecision = rankCandidates({
      pools,
      candidates,
      poolSnapshots: {
        rl_pool: makeSnapshot({ poolId: 'rl_pool', source: 'cooldown_only', activeInFlight: 2 })
      },
      now: NOW
    })

    expect(idleDecision.rankedCandidates[0].breakdown?.headroomScore).toBe(25)
    expect(busyDecision.rankedCandidates[0].breakdown?.headroomScore).toBe(25)
    expect(busyDecision.rankedCandidates[0].breakdown?.inFlightPenalty).toBe(12.5)
  })

  it('never treats unknown quota as 0% used and blocks unknown in auto mode by default', () => {
    const pools = [
      makePool({ poolId: 'unknown_pool', kind: 'window', costTier: 'subscription' }),
      makePool({ poolId: 'known_pool', kind: 'window', costTier: 'subscription' })
    ]
    const candidates = [
      makeCandidate({ candidateId: 'devin:unknown', agent: 'devin', poolId: 'unknown_pool' }),
      makeCandidate({ candidateId: 'codex:known', agent: 'codex', poolId: 'known_pool' })
    ]
    const snapshots = {
      unknown_pool: makeSnapshot({ poolId: 'unknown_pool', source: 'unknown' }),
      known_pool: makeSnapshot({
        poolId: 'known_pool',
        source: 'live_quota',
        primaryWindow: { usedPercent: 20, windowMinutes: 300, resetsAt: NOW + 3_600_000 }
      })
    }

    const advisory = rankCandidates({
      pools,
      candidates,
      poolSnapshots: snapshots,
      mode: 'advisory',
      now: NOW
    })
    const unknownAdvisory = advisory.rankedCandidates.find((c) => c.candidateId === 'devin:unknown')
    expect(unknownAdvisory?.eligible).toBe(true)
    expect(unknownAdvisory?.breakdown?.headroomScore).toBe(15)
    expect(unknownAdvisory?.breakdown?.uncertaintyPenalty).toBe(12)

    const auto = rankCandidates({
      pools,
      candidates,
      poolSnapshots: snapshots,
      mode: 'auto',
      now: NOW
    })
    const unknownAuto = auto.rankedCandidates.find((c) => c.candidateId === 'devin:unknown')
    expect(unknownAuto?.eligible).toBe(false)
    expect(unknownAuto?.skipReasons).toContain('unknown_disallowed_in_auto')
  })

  it('hard-exhausts only fresh live windows, while stale windows and soft-budget overrun remain eligible', () => {
    const pools = [
      makePool({ poolId: 'fresh_exhausted', kind: 'window', costTier: 'subscription' }),
      makePool({ poolId: 'stale_exhausted', kind: 'window', costTier: 'subscription' }),
      makePool({ poolId: 'over_budget', kind: 'credits', costTier: 'credits' })
    ]
    const candidates = [
      makeCandidate({ candidateId: 'a:fresh', agent: 'codex', poolId: 'fresh_exhausted' }),
      makeCandidate({ candidateId: 'b:stale', agent: 'antigravity', poolId: 'stale_exhausted' }),
      makeCandidate({ candidateId: 'c:credits', agent: 'pi', poolId: 'over_budget' })
    ]
    const snapshots = {
      fresh_exhausted: makeSnapshot({
        poolId: 'fresh_exhausted',
        source: 'live_quota',
        isStale: false,
        primaryWindow: { usedPercent: 98, windowMinutes: 300, resetsAt: NOW + 600_000 }
      }),
      stale_exhausted: makeSnapshot({
        poolId: 'stale_exhausted',
        source: 'live_quota',
        isStale: true,
        primaryWindow: { usedPercent: 99, windowMinutes: 300, resetsAt: NOW + 600_000 }
      }),
      over_budget: makeSnapshot({
        poolId: 'over_budget',
        source: 'local_budget',
        localBudgetUsedPercent: 120
      })
    }

    const decision = rankCandidates({ pools, candidates, poolSnapshots: snapshots, now: NOW })
    const fresh = decision.rankedCandidates.find((c) => c.candidateId === 'a:fresh')
    const stale = decision.rankedCandidates.find((c) => c.candidateId === 'b:stale')
    const credits = decision.rankedCandidates.find((c) => c.candidateId === 'c:credits')

    expect(fresh?.eligible).toBe(false)
    expect(fresh?.skipReasons).toContain('pool_exhausted')
    expect(stale?.eligible).toBe(true)
    expect(credits?.eligible).toBe(true)
    expect(credits?.breakdown?.softBudgetOverrunPenalty).toBe(30)
    expect(credits?.summary).toContain('soft budget overrun')
  })

  it('produces a strictly transitive deterministic order under quantized tie-breaking', () => {
    const pools = [
      makePool({ poolId: 'p1', kind: 'window', costTier: 'subscription', maxConcurrency: 4 }),
      makePool({ poolId: 'p2', kind: 'window', costTier: 'subscription', maxConcurrency: 4 }),
      makePool({ poolId: 'p3', kind: 'window', costTier: 'subscription', maxConcurrency: 4 })
    ]
    // Craft three candidates whose unquantized scores sit within 0.4 of each other so they share quantizedScore,
    // exercising tie-breakers: activeInFlight asc -> observation reliability desc -> candidateId asc.
    const candidates = [
      makeCandidate({
        candidateId: 'c:third',
        agent: 'codex',
        poolId: 'p3',
        taskAffinity: { standard: 80 }
      }),
      makeCandidate({
        candidateId: 'a:first',
        agent: 'codex',
        poolId: 'p1',
        taskAffinity: { standard: 80 }
      }),
      makeCandidate({
        candidateId: 'b:second',
        agent: 'codex',
        poolId: 'p2',
        taskAffinity: { standard: 80 }
      })
    ]
    const snapshots = {
      p1: makeSnapshot({
        poolId: 'p1',
        source: 'live_quota',
        primaryWindow: { usedPercent: 40, windowMinutes: 300, resetsAt: null },
        activeInFlight: 0
      }),
      p2: makeSnapshot({
        poolId: 'p2',
        source: 'live_quota',
        primaryWindow: { usedPercent: 40, windowMinutes: 300, resetsAt: null },
        activeInFlight: 1
      }),
      p3: makeSnapshot({
        poolId: 'p3',
        source: 'live_quota',
        primaryWindow: { usedPercent: 40, windowMinutes: 300, resetsAt: null },
        activeInFlight: 0
      })
    }

    const forward = rankCandidates({ pools, candidates, poolSnapshots: snapshots, now: NOW })
    const reversed = rankCandidates({
      pools,
      candidates: candidates.toReversed(),
      poolSnapshots: snapshots,
      now: NOW
    })

    const expectedOrder = ['a:first', 'c:third', 'b:second']
    expect(forward.rankedCandidates.map((c) => c.candidateId)).toEqual(expectedOrder)
    expect(reversed.rankedCandidates.map((c) => c.candidateId)).toEqual(expectedOrder)
  })

  it('applies off-peak UTC discount boost to credits pools during wrap-around discount hours', () => {
    const pools = [
      makePool({
        poolId: 'ds_api',
        kind: 'credits',
        costTier: 'credits',
        offPeakDiscount: { startUtc: '16:30', endUtc: '00:30', discountMultiplier: 0.5 }
      })
    ]
    const candidates = [
      makeCandidate({ candidateId: 'pi:ds-official', agent: 'pi', poolId: 'ds_api' })
    ]
    const snapshots = {
      ds_api: makeSnapshot({
        poolId: 'ds_api',
        source: 'local_budget',
        localBudgetUsedPercent: 20
      })
    }

    const peakTime = Date.UTC(2026, 11, 11, 10, 0) // 10:00 UTC (18:00 UTC+8, peak)
    const offPeakTime = Date.UTC(2026, 11, 11, 18, 0) // 18:00 UTC (02:00 UTC+8, off-peak)

    const peakDecision = rankCandidates({
      pools,
      candidates,
      poolSnapshots: snapshots,
      now: peakTime
    })
    const offPeakDecision = rankCandidates({
      pools,
      candidates,
      poolSnapshots: snapshots,
      now: offPeakTime
    })

    expect(peakDecision.rankedCandidates[0].breakdown?.costTierScore).toBe(0)
    expect(offPeakDecision.rankedCandidates[0].breakdown?.costTierScore).toBe(7.5)
    expect(offPeakDecision.rankedCandidates[0].summary).toContain('off-peak 50% off')
  })

  it('keeps an unused pay-per-token credits pool ranked below a healthy prepaid subscription pool', () => {
    const pools = [
      makePool({ poolId: 'sub_pool', kind: 'window', costTier: 'subscription', maxConcurrency: 2 }),
      makePool({ poolId: 'api_pool', kind: 'credits', costTier: 'credits', maxConcurrency: 4 })
    ]
    const candidates = [
      makeCandidate({
        candidateId: 'antigravity:default',
        agent: 'antigravity',
        poolId: 'sub_pool'
      }),
      makeCandidate({ candidateId: 'pi:deepseek-official', agent: 'pi', poolId: 'api_pool' })
    ]
    const snapshots = {
      sub_pool: makeSnapshot({
        poolId: 'sub_pool',
        source: 'live_quota',
        primaryWindow: { usedPercent: 50, windowMinutes: 300, resetsAt: NOW + 3_600_000 },
        activeInFlight: 1
      }),
      api_pool: makeSnapshot({
        poolId: 'api_pool',
        source: 'local_budget',
        localBudgetUsedPercent: 0,
        activeInFlight: 0
      })
    }

    const decision = rankCandidates({ pools, candidates, poolSnapshots: snapshots, now: NOW })
    expect(decision.selectedCandidateId).toBe('antigravity:default')
  })

  describe('reset urgency bonus', () => {
    function bonusFor(snapshot: PoolRuntimeSnapshot): number {
      const pools = [makePool({ poolId: 'p', kind: 'window', costTier: 'subscription' })]
      const candidates = [makeCandidate({ candidateId: 'a:c', agent: 'codex', poolId: 'p' })]
      const decision = rankCandidates({
        pools,
        candidates,
        poolSnapshots: { p: snapshot },
        now: NOW
      })
      const breakdown = decision.rankedCandidates[0].breakdown
      if (!breakdown) {
        throw new Error('expected an eligible ranked candidate')
      }
      return breakdown.resetUrgencyBonus
    }

    it.each([
      { affinity: 80, expectedWinner: 'a:fresh' },
      { affinity: 85, expectedWinner: 'b:weekly' }
    ])(
      'scores an early 7d window at +0.35 (affinity $affinity)',
      ({ affinity, expectedWinner }) => {
        const pools = [
          makePool({ poolId: 'fresh', kind: 'window', costTier: 'subscription' }),
          makePool({ poolId: 'weekly', kind: 'window', costTier: 'subscription' })
        ]
        const candidates = [
          makeCandidate({
            candidateId: 'a:fresh',
            agent: 'codex',
            poolId: 'fresh',
            taskAffinity: { standard: affinity }
          }),
          makeCandidate({
            candidateId: 'b:weekly',
            agent: 'antigravity',
            poolId: 'weekly',
            taskAffinity: { standard: affinity }
          })
        ]
        const snapshots = {
          fresh: makeSnapshot({
            poolId: 'fresh',
            primaryWindow: { usedPercent: 0, windowMinutes: 300, resetsAt: NOW + 300 * 60_000 }
          }),
          weekly: makeSnapshot({
            poolId: 'weekly',
            primaryWindow: {
              usedPercent: 0,
              windowMinutes: 10080,
              resetsAt: NOW + 5 * 24 * 3_600_000
            }
          })
        }

        const decision = rankCandidates({
          pools,
          candidates,
          poolSnapshots: snapshots,
          now: NOW
        })
        const weekly = decision.rankedCandidates.find((c) => c.candidateId === 'b:weekly')
        const fresh = decision.rankedCandidates.find((c) => c.candidateId === 'a:fresh')
        expect(fresh?.breakdown?.resetUrgencyBonus).toBe(0)
        expect(weekly?.breakdown?.resetUrgencyBonus).toBeCloseTo(0.35, 2)
        // affinity 80 quantizes both totals to 75 (ID tie-break); 85 puts fresh at
        // 76.25->76 vs weekly 76.60->77, so the +0.35 crosses the rounding line.
        expect(decision.selectedCandidateId).toBe(expectedWinner)
      }
    )

    it('ranks tail-end urgency as 7d > 1d > 5h at equal remaining quota', () => {
      const weekly = bonusFor(
        makeSnapshot({
          poolId: 'p',
          primaryWindow: {
            usedPercent: 20,
            windowMinutes: 10080,
            resetsAt: NOW + 24 * 3_600_000
          }
        })
      )
      const daily = bonusFor(
        makeSnapshot({
          poolId: 'p',
          primaryWindow: { usedPercent: 20, windowMinutes: 1440, resetsAt: NOW + 4 * 3_600_000 }
        })
      )
      const fiveHour = bonusFor(
        makeSnapshot({
          poolId: 'p',
          primaryWindow: { usedPercent: 20, windowMinutes: 300, resetsAt: NOW + 30 * 60_000 }
        })
      )

      expect(weekly).toBeCloseTo(7.24, 1)
      expect(daily).toBeCloseTo(4.4, 1)
      expect(fiveHour).toBeCloseTo(3.4, 1)
      expect(weekly).toBeGreaterThan(daily)
      expect(daily).toBeGreaterThan(fiveHour)
    })

    it('awards no urgency bonus when consumption is ahead of elapsed time', () => {
      const bonus = bonusFor(
        makeSnapshot({
          poolId: 'p',
          primaryWindow: {
            usedPercent: 70,
            windowMinutes: 300,
            resetsAt: NOW + 150 * 60_000
          }
        })
      )
      expect(bonus).toBe(0)
    })

    it('caps urgency by the bottleneck window and zeroes it at the 10% boundary', () => {
      const capped = bonusFor(
        makeSnapshot({
          poolId: 'p',
          primaryWindow: { usedPercent: 20, windowMinutes: 300, resetsAt: NOW + 30 * 60_000 },
          secondaryWindow: {
            usedPercent: 85,
            windowMinutes: 10080,
            resetsAt: NOW + 3 * 24 * 3_600_000
          }
        })
      )
      expect(capped).toBeCloseTo(0.73, 2)

      const exhausted = bonusFor(
        makeSnapshot({
          poolId: 'p',
          primaryWindow: { usedPercent: 20, windowMinutes: 300, resetsAt: NOW + 30 * 60_000 },
          secondaryWindow: {
            usedPercent: 90,
            windowMinutes: 10080,
            resetsAt: NOW + 3 * 24 * 3_600_000
          }
        })
      )
      expect(exhausted).toBe(0)
    })

    it('shows the winning window period and countdown in the summary', () => {
      const pools = [makePool({ poolId: 'p', kind: 'window', costTier: 'subscription' })]
      const candidates = [makeCandidate({ candidateId: 'a:c', agent: 'codex', poolId: 'p' })]
      const snapshots = {
        p: makeSnapshot({
          poolId: 'p',
          primaryWindow: {
            usedPercent: 50,
            windowMinutes: 300,
            resetsAt: NOW + 4 * 3_600_000
          },
          secondaryWindow: {
            usedPercent: 20,
            windowMinutes: 10080,
            resetsAt: NOW + 24 * 3_600_000
          }
        })
      }

      const decision = rankCandidates({ pools, candidates, poolSnapshots: snapshots, now: NOW })
      const entry = decision.rankedCandidates[0]
      expect(entry.breakdown?.resetUrgencyBonus).toBeGreaterThanOrEqual(1.5)
      expect(entry.summary).toContain('7d resets in 24h')
      expect(entry.summary).not.toContain('5h resets')
    })
  })
})

describe('reset-fit upgrade (issue #260)', () => {
  const dailyNearReset = {
    observedAt: NOW,
    usedPercent: 40,
    windowMinutes: 1440,
    resetsAt: NOW + 3 * 3_600_000
  }
  const weeklyAmple = {
    observedAt: NOW,
    usedPercent: 40,
    windowMinutes: 10080,
    resetsAt: NOW + 4 * 24 * 3_600_000
  }
  const pool = makePool({ poolId: 'devin_plan' })
  const candidates = [
    makeCandidate({
      candidateId: 'devin:a-plain',
      agent: 'devin',
      poolId: 'devin_plan',
      taskAffinity: { heavy: 80 }
    }),
    makeCandidate({
      candidateId: 'devin:z-fit',
      agent: 'devin',
      poolId: 'devin_plan',
      taskAffinity: { heavy: 80 },
      resetFitBonus: { heavy: 8 }
    })
  ]
  const activeSnapshot = makeSnapshot({
    poolId: 'devin_plan',
    primaryWindow: dailyNearReset,
    secondaryWindow: weeklyAmple
  })
  const rank = (snapshot = activeSnapshot, mode: 'advisory' | 'auto' = 'advisory') =>
    rankCandidates({
      pools: [pool],
      candidates,
      poolSnapshots: { devin_plan: snapshot },
      taskTier: 'heavy',
      mode,
      now: NOW
    })

  it('prefers the better task fit while quota nears reset with headroom', () => {
    const decision = rank()
    const fit = decision.rankedCandidates.find((c) => c.candidateId === 'devin:z-fit')
    const plain = decision.rankedCandidates.find((c) => c.candidateId === 'devin:a-plain')
    expect(fit?.breakdown?.resetFitBonus).toBe(8)
    expect(plain?.breakdown?.resetFitBonus).toBe(0)
    expect(decision.selectedCandidateId).toBe('devin:z-fit')
    const inactive = rank(activeSnapshot, 'auto')
    expect(inactive.selectedCandidateId).toBe('devin:a-plain')
    expect(
      inactive.rankedCandidates.find((c) => c.candidateId === 'devin:z-fit')?.breakdown
        ?.resetFitBonus
    ).toBe(0)
  })

  it('does not trigger when the weekly window is tight though daily resets soon', () => {
    const decision = rank(
      makeSnapshot({
        poolId: 'devin_plan',
        primaryWindow: dailyNearReset,
        secondaryWindow: { ...weeklyAmple, usedPercent: 85 }
      })
    )
    expect(decision.selectedCandidateId).toBe('devin:a-plain')
    expect(
      decision.rankedCandidates.find((c) => c.candidateId === 'devin:z-fit')?.breakdown
        ?.resetFitBonus
    ).toBe(0)
  })

  it.each([
    ['missing weekly window', { primaryWindow: dailyNearReset, secondaryWindow: null }],
    [
      'stale weekly observation',
      {
        primaryWindow: dailyNearReset,
        secondaryWindow: { ...weeklyAmple, observedAt: NOW - 31 * 60_000 }
      }
    ],
    [
      'summary-provenance windows',
      {
        primaryWindow: { ...dailyNearReset, provenance: 'summary' as const },
        secondaryWindow: { ...weeklyAmple, provenance: 'summary' as const }
      }
    ],
    [
      'no window near reset',
      {
        primaryWindow: { ...dailyNearReset, resetsAt: NOW + 10 * 3_600_000 },
        secondaryWindow: weeklyAmple
      }
    ]
  ])('stays closed when %s', (_label, windows) => {
    const decision = rank(
      makeSnapshot({ poolId: 'devin_plan', ...windows } as Parameters<typeof makeSnapshot>[0])
    )
    expect(decision.selectedCandidateId).toBe('devin:a-plain')
  })

  it('stays closed when the pool observation is unattributed', () => {
    const decision = rank(
      makeSnapshot({
        poolId: 'devin_plan',
        observationIsAttributed: false,
        primaryWindow: dailyNearReset,
        secondaryWindow: weeklyAmple
      })
    )
    expect(decision.selectedCandidateId).toBe('devin:a-plain')
    expect(
      decision.rankedCandidates.find((c) => c.candidateId === 'devin:z-fit')?.breakdown
        ?.resetFitBonus
    ).toBe(0)
  })

  it('never applies outside Devin window pools', () => {
    const codexPool = makePool({ poolId: 'codex_plan' })
    const codexCandidates = candidates.map((c) => ({ ...c, agent: 'codex', poolId: 'codex_plan' }))
    const decision = rankCandidates({
      pools: [codexPool],
      candidates: codexCandidates,
      poolSnapshots: { codex_plan: activeSnapshot },
      taskTier: 'heavy',
      now: NOW
    })
    expect(
      decision.rankedCandidates.find((c) => c.candidateId === 'devin:z-fit')?.breakdown
        ?.resetFitBonus
    ).toBe(0)
  })

  it('caps the bonus at the configured maximum', () => {
    const capped = candidates.map((c) =>
      c.candidateId === 'devin:z-fit' ? { ...c, resetFitBonus: { heavy: 50 } } : c
    )
    const decision = rankCandidates({
      pools: [pool],
      candidates: capped,
      poolSnapshots: { devin_plan: activeSnapshot },
      taskTier: 'heavy',
      now: NOW
    })
    expect(
      decision.rankedCandidates.find((c) => c.candidateId === 'devin:z-fit')?.breakdown
        ?.resetFitBonus
    ).toBe(10)
  })

  it('honours the tier key: a light-only bonus does not leak into heavy', () => {
    const lightFit = candidates.map((c) =>
      c.candidateId === 'devin:z-fit' ? { ...c, resetFitBonus: { light: 9 } } : c
    )
    const decision = rankCandidates({
      pools: [pool],
      candidates: lightFit,
      poolSnapshots: { devin_plan: activeSnapshot },
      taskTier: 'heavy',
      now: NOW
    })
    expect(
      decision.rankedCandidates.find((c) => c.candidateId === 'devin:z-fit')?.breakdown
        ?.resetFitBonus
    ).toBe(0)
    expect(decision.selectedCandidateId).toBe('devin:a-plain')
  })
})

describe('pace penalty (issue #434)', () => {
  const SIX_DAYS = 6 * 24 * 3_600_000
  function weekly(usedPercent: number, remainingMs = SIX_DAYS) {
    return { observedAt: NOW, usedPercent, windowMinutes: 10080, resetsAt: NOW + remainingMs }
  }

  function paceFor(
    snapshot: PoolRuntimeSnapshot,
    options: {
      sensitivity?: number
      poolKind?: QuotaPoolConfig['kind']
    } = {}
  ): number {
    const pools = [makePool({ poolId: 'p', kind: options.poolKind ?? 'window' })]
    const candidates = [
      makeCandidate({
        candidateId: 'a:c',
        agent: 'codex',
        poolId: 'p',
        ...(options.sensitivity !== undefined ? { paceSensitivity: options.sensitivity } : {})
      })
    ]
    const decision = rankCandidates({
      pools,
      candidates,
      poolSnapshots: { p: snapshot },
      now: NOW
    })
    const breakdown = decision.rankedCandidates[0].breakdown
    if (!breakdown) {
      throw new Error('expected an eligible ranked candidate')
    }
    return breakdown.pacePenalty ?? 0
  }

  it('penalizes only windows burning ahead of elapsed time', () => {
    // 1/7 of the window elapsed but 30% used: 15 * (6/7 - 0.7) ≈ 2.36.
    expect(paceFor(makeSnapshot({ poolId: 'p', primaryWindow: weekly(30) }))).toBeCloseTo(2.36, 2)
    // On pace (~14.3% used at 1/7 elapsed) and behind pace (5% used) score nothing.
    expect(paceFor(makeSnapshot({ poolId: 'p', primaryWindow: weekly(100 / 7) }))).toBeLessThan(
      0.01
    )
    expect(paceFor(makeSnapshot({ poolId: 'p', primaryWindow: weekly(5) }))).toBe(0)
  })

  it('takes the worst active window instead of summing them', () => {
    const pace = paceFor(
      makeSnapshot({
        poolId: 'p',
        primaryWindow: {
          observedAt: NOW,
          usedPercent: 30,
          windowMinutes: 1440,
          resetsAt: NOW + 20 * 3_600_000
        },
        secondaryWindow: weekly(50)
      })
    )
    // 7d: 15 * (6/7 - 0.5) ≈ 5.36 beats the 1d window's 10 * (5/6 - 0.7).
    expect(pace).toBeCloseTo(5.36, 2)
  })

  it('scales by candidate sensitivity and caps the deduction at 25', () => {
    const snapshot = makeSnapshot({ poolId: 'p', primaryWindow: weekly(95) })
    expect(paceFor(snapshot)).toBe(10)
    expect(paceFor(snapshot, { sensitivity: 2 })).toBe(20)
    expect(paceFor(snapshot, { sensitivity: 5 })).toBe(25)
    expect(paceFor(snapshot, { sensitivity: 0 })).toBe(0)
  })

  it('subtracts the effective penalty from the total score', () => {
    const snapshot = makeSnapshot({ poolId: 'p', primaryWindow: weekly(95) })
    const breakdownFor = (paceSensitivity?: number) =>
      rankCandidates({
        pools: [makePool({ poolId: 'p' })],
        candidates: [
          makeCandidate({
            candidateId: 'a:c',
            agent: 'codex',
            poolId: 'p',
            ...(paceSensitivity !== undefined ? { paceSensitivity } : {})
          })
        ],
        poolSnapshots: { p: snapshot },
        now: NOW
      }).rankedCandidates[0].breakdown

    const plain = breakdownFor()
    const sensitive = breakdownFor(2)
    expect(plain?.pacePenalty).toBe(10)
    expect(sensitive?.pacePenalty).toBe(20)
    expect((plain?.totalScore ?? 0) - (sensitive?.totalScore ?? 0)).toBeCloseTo(10, 2)
  })

  it('uses wall clock in auto mode but the activity schedule in advisory mode', () => {
    // Friday 22:00 Asia/Singapore; the 6h window ends at Saturday 02:00, so the
    // remaining hours are mostly off-hours/weekend and shrink in effective time.
    const now = Date.UTC(2027, 0, 1, 14, 0)
    const schedule: QuotaActivityScheduleConfig = {
      timeZone: 'Asia/Singapore',
      weekdayActiveStart: '09:00',
      weekdayActiveEnd: '23:00',
      weekendWeight: 0.05,
      offHoursWeight: 0.05
    }
    const snapshot = makeSnapshot({
      poolId: 'p',
      observedAt: now,
      primaryWindow: {
        observedAt: now,
        usedPercent: 60,
        windowMinutes: 360,
        resetsAt: now + 4 * 3_600_000
      }
    })
    const run = (mode: RoutingMode, activitySchedule?: QuotaActivityScheduleConfig): number =>
      rankCandidates({
        pools: [makePool({ poolId: 'p' })],
        candidates: [makeCandidate({ candidateId: 'a:c', agent: 'codex', poolId: 'p' })],
        poolSnapshots: { p: snapshot },
        mode,
        ...(activitySchedule ? { activitySchedule } : {}),
        now
      }).rankedCandidates[0].breakdown?.pacePenalty ?? 0

    // Wall clock: 6 * (2/3 - 0.4) = 1.6.
    expect(run('auto')).toBeCloseTo(1.6, 2)
    expect(run('auto', schedule)).toBeCloseTo(1.6, 2)
    // Effective remaining time (~36% of the window) is below 40% used, so no overrun.
    expect(run('advisory', schedule)).toBe(0)
  })

  it('treats a reset further away than the window length as the window start', () => {
    const pace = paceFor(
      makeSnapshot({
        poolId: 'p',
        primaryWindow: {
          observedAt: NOW,
          usedPercent: 50,
          windowMinutes: 1440,
          resetsAt: NOW + 10 * 24 * 3_600_000
        }
      })
    )
    // Time-left ratio clamps to 1, so overrun equals the used ratio: 10 * 0.5.
    expect(pace).toBe(5)
  })

  it('still scores stale and summary live-quota windows', () => {
    expect(
      paceFor(makeSnapshot({ poolId: 'p', isStale: true, primaryWindow: weekly(30) }))
    ).toBeCloseTo(2.36, 2)
    expect(
      paceFor(
        makeSnapshot({
          poolId: 'p',
          primaryWindow: { ...weekly(30), provenance: 'summary' }
        })
      )
    ).toBeCloseTo(2.36, 2)
  })

  it('never penalizes pools that are not live window quota', () => {
    expect(
      paceFor(makeSnapshot({ poolId: 'p', primaryWindow: weekly(95) }), {
        poolKind: 'rate_limit_only'
      })
    ).toBe(0)
    expect(
      paceFor(makeSnapshot({ poolId: 'p', source: 'local_budget', primaryWindow: weekly(95) }))
    ).toBe(0)
  })
})

describe('off-peak only gate (issue #766)', () => {
  // DeepSeek-style valley windows: inactive Mon-Fri 01:00-04:00 & 06:00-10:00 UTC.
  const offPeakDiscount = {
    discountMultiplier: 0.5,
    offPeakWindowsUtc: [
      { startUtc: '04:00', endUtc: '06:00' },
      { startUtc: '10:00', endUtc: '01:00' }
    ],
    weekendsAllDay: true,
    timeZone: 'Asia/Shanghai'
  }
  const PEAK = Date.UTC(2026, 0, 5, 2, 30) // Mon 02:30 UTC = Beijing 10:30, peak
  const VALLEY = Date.UTC(2026, 0, 5, 5, 0) // Mon 05:00 UTC = Beijing 13:00, valley

  function gatedInput(
    mode?: 'advisory' | 'auto',
    onlyDuringOffPeak = true,
    discount: QuotaPoolOffPeakDiscount = offPeakDiscount
  ) {
    return {
      pools: [
        makePool({
          poolId: 'api_pool',
          kind: 'credits',
          costTier: 'credits',
          maxConcurrency: 4,
          offPeakDiscount: { ...discount, onlyDuringOffPeak }
        })
      ],
      candidates: [makeCandidate({ candidateId: 'pi:api', agent: 'pi', poolId: 'api_pool' })],
      poolSnapshots: {
        api_pool: makeSnapshot({
          poolId: 'api_pool',
          source: 'local_budget' as const,
          localBudgetUsedPercent: 10
        })
      },
      mode
    }
  }

  it.each(['advisory', 'auto'] as const)(
    'skips the pool outside off-peak windows in %s mode',
    (mode) => {
      const decision = rankCandidates({ ...gatedInput(mode), now: PEAK })
      const ranked = decision.rankedCandidates[0]
      expect(ranked.eligible).toBe(false)
      expect(ranked.skipReasons).toContain('outside_off_peak_window')
      expect(ranked.summary).toContain('off-peak only')
      // No peak-price fallback even when it is the only candidate.
      expect(decision.selectedCandidateId).toBeNull()
    }
  )

  it('admits the pool on a weekday CN statutory holiday (issue #829)', () => {
    // Fri 2027-01-01 (元旦) Beijing 10:30 = UTC 02:30 — the same peak clock as
    // PEAK, but the whole local day is off-peak under holidayCalendar 'CN'.
    const HOLIDAY_PEAK = Date.UTC(2027, 0, 1, 2, 30)
    for (const mode of ['advisory', 'auto'] as const) {
      const decision = rankCandidates({
        ...gatedInput(mode, true, { ...offPeakDiscount, holidayCalendar: 'CN' }),
        now: HOLIDAY_PEAK
      })
      const ranked = decision.rankedCandidates[0]
      expect(ranked.eligible).toBe(true)
      expect(ranked.skipReasons).toEqual([])
      expect(ranked.summary).toContain('off-peak')
      expect(decision.selectedCandidateId).toBe('pi:api')
    }
  })

  it('restores eligibility once the discount window opens', () => {
    for (const mode of ['advisory', 'auto'] as const) {
      const decision = rankCandidates({ ...gatedInput(mode), now: VALLEY })
      expect(decision.rankedCandidates[0].eligible).toBe(true)
      expect(decision.rankedCandidates[0].skipReasons).toEqual([])
      expect(decision.selectedCandidateId).toBe('pi:api')
    }
  })

  it('keeps peak-time eligibility when onlyDuringOffPeak is unset or false', () => {
    for (const discount of [offPeakDiscount, { ...offPeakDiscount, onlyDuringOffPeak: false }]) {
      const decision = rankCandidates({
        pools: [
          makePool({
            poolId: 'api_pool',
            kind: 'credits',
            costTier: 'credits',
            maxConcurrency: 4,
            offPeakDiscount: discount
          })
        ],
        candidates: [makeCandidate({ candidateId: 'pi:api', agent: 'pi', poolId: 'api_pool' })],
        poolSnapshots: {
          api_pool: makeSnapshot({
            poolId: 'api_pool',
            source: 'local_budget',
            localBudgetUsedPercent: 10
          })
        },
        now: PEAK
      })
      expect(decision.rankedCandidates[0].eligible).toBe(true)
      expect(decision.rankedCandidates[0].skipReasons).toEqual([])
    }
  })
})
