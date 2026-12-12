import { describe, expect, it } from 'vitest'
import { rankCandidates } from './agent-quota-ranker'
import type {
  AgentCandidateConfig,
  PoolRuntimeSnapshot,
  QuotaPoolConfig
} from './agent-quota-routing-types'

const NOW = 1_800_000_000_000

function makePool(overrides: Partial<QuotaPoolConfig> & Pick<QuotaPoolConfig, 'poolId'>): QuotaPoolConfig {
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

describe('agent-quota-ranker', () => {
  it('prefers free rate-limit pool over credits pool when both are healthy', () => {
    const pools = [
      makePool({ poolId: 'free_pool', kind: 'rate_limit_only', costTier: 'free', maxConcurrency: 2 }),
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

    const peakDecision = rankCandidates({ pools, candidates, poolSnapshots: snapshots, now: peakTime })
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
      makeCandidate({ candidateId: 'antigravity:default', agent: 'antigravity', poolId: 'sub_pool' }),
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
