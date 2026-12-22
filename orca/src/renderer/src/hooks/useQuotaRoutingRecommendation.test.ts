// @vitest-environment happy-dom

import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  decisionDeadline,
  formatPoolHintTooltip,
  indexQuotaRecommendations,
  useQuotaRoutingRecommendation
} from './useQuotaRoutingRecommendation'
import type { RoutingDecisionSnapshot } from '../../../shared/agent-quota-routing-types'

const NOW = 1_800_000_000_000

const SAMPLE_DECISION: RoutingDecisionSnapshot = {
  schemaVersion: 1,
  decisionId: 'dec_1',
  decidedAt: NOW,
  mode: 'advisory',
  taskTier: 'standard',
  requiredCapabilities: [],
  selectedCandidateId: 'codex:default',
  rankedCandidates: [
    {
      candidateId: 'codex:default',
      agent: 'codex',
      profile: 'default',
      poolId: 'codex_primary',
      eligible: true,
      skipReasons: [],
      breakdown: {
        costTierScore: 20,
        headroomScore: 28,
        resetUrgencyBonus: 5,
        resetFitBonus: 0,
        taskAffinityScore: 22.5,
        inFlightPenalty: 0,
        softBudgetOverrunPenalty: 0,
        healthPenalty: 0,
        uncertaintyPenalty: 0,
        totalScore: 75.5,
        quantizedScore: 76
      },
      summary: 'subscription · 80% left · 0/3 active'
    },
    {
      candidateId: 'codebuddy:free',
      agent: 'codebuddy',
      profile: 'intl-free-ds',
      poolId: 'shared_free',
      eligible: false,
      skipReasons: ['pool_cooldown'],
      breakdown: null,
      summary: 'cooldown 2m'
    }
  ],
  poolSnapshots: {
    codex_primary: {
      poolId: 'codex_primary',
      observedAt: NOW,
      source: 'live_quota',
      isStale: false,
      primaryWindow: { usedPercent: 20, windowMinutes: 300, resetsAt: NOW + 3_600_000 },
      secondaryWindow: null,
      localBudgetUsedPercent: null,
      activeInFlight: 0,
      cooldownUntil: null,
      cooldownReason: null,
      recentErrorCount: 0
    },
    shared_free: {
      poolId: 'shared_free',
      observedAt: NOW,
      source: 'cooldown_only',
      isStale: false,
      primaryWindow: null,
      secondaryWindow: null,
      localBudgetUsedPercent: null,
      activeInFlight: 1,
      cooldownUntil: NOW + 90_000,
      cooldownReason: 'manual',
      recentErrorCount: 0
    }
  }
}

describe('useQuotaRoutingRecommendation', () => {
  it('returns null when decision is null or has no candidates', () => {
    expect(indexQuotaRecommendations(null)).toBeNull()
    expect(
      indexQuotaRecommendations({
        ...SAMPLE_DECISION,
        selectedCandidateId: null,
        rankedCandidates: []
      })
    ).toBeNull()
  })

  it('indexes top recommended agent and marks cooled-down agents for dimming without disabling', () => {
    const indexed = indexQuotaRecommendations(SAMPLE_DECISION)
    expect(indexed?.topCandidate?.candidateId).toBe('codex:default')
    expect(indexed?.byAgent.get('codex')?.isTopRecommended).toBe(true)
    expect(indexed?.byAgent.get('codex')?.isCooldownOrFull).toBe(false)
    expect(indexed?.byAgent.get('codebuddy')?.isTopRecommended).toBe(false)
    expect(indexed?.byAgent.get('codebuddy')?.isCooldownOrFull).toBe(true)
  })

  it('formats pool hint tooltip with source and cooldown remaining seconds', () => {
    const indexed = indexQuotaRecommendations(SAMPLE_DECISION)
    const hint = indexed?.byAgent.get('codebuddy')
    expect(hint).toBeDefined()
    const tooltip = formatPoolHintTooltip(hint!.candidate, hint!.pool, NOW)
    expect(tooltip).toContain('codebuddy:free (shared_free)')
    expect(tooltip).toContain('Source: cooldown_only')
    expect(tooltip).toContain('Cooldown: 90s remaining (manual)')
  })
})

function rescueDecision(resetsInMs: number, now = Date.now()): RoutingDecisionSnapshot {
  const resetsAt = now + resetsInMs
  return {
    ...SAMPLE_DECISION,
    decidedAt: now,
    rankedCandidates: SAMPLE_DECISION.rankedCandidates.map((candidate) =>
      candidate.candidateId === 'codex:default'
        ? {
            ...candidate,
            priority: {
              level: 'P0' as const,
              windowMinutes: 10080,
              resetsAt,
              effectiveRemainingPercent: 50,
              validUntil: resetsAt
            }
          }
        : candidate
    )
  }
}

describe('decision expiry shared by every advisory surface', () => {
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('reports the earliest P0 reset as the deadline and is unbounded without a rescue', () => {
    expect(decisionDeadline(SAMPLE_DECISION)).toBe(Number.POSITIVE_INFINITY)
    expect(decisionDeadline(null)).toBe(Number.POSITIVE_INFINITY)
    const now = Date.now()
    expect(decisionDeadline(rescueDecision(120_000, now))).toBe(now + 120_000)
  })

  it('drops the rescue while the picker stays open across its reset point', async () => {
    vi.useFakeTimers()
    const now = Date.now()
    const recommend = vi.fn().mockResolvedValue(rescueDecision(2_000, now))
    vi.stubGlobal('window', { ...globalThis.window, api: { quotaRouting: { recommend } } })

    const { result } = renderHook(() => useQuotaRoutingRecommendation({ enabled: true }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(result.current?.topCandidate?.candidateId).toBe('codex:default')

    // Advance in ticks, as the real clock does: one large advance would not let the hook
    // re-render between timer callbacks.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_100)
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_100)
    })

    // Crossing the reset point invalidates the cached rescue and asks for a fresh ranking;
    // the expired one must not stay selectable while that request is in flight.
    expect(recommend).toHaveBeenCalledTimes(2)
    expect(result.current).toBeNull()
  })

  it('does not reveal an expired cached recommendation when reopened after its window closed', async () => {
    vi.useFakeTimers()
    const now = Date.now()
    const recommend = vi.fn().mockResolvedValue(rescueDecision(2_000, now))
    vi.stubGlobal('window', { ...globalThis.window, api: { quotaRouting: { recommend } } })

    const { result, rerender } = renderHook(
      ({ enabled }: { enabled: boolean }) => useQuotaRoutingRecommendation({ enabled }),
      { initialProps: { enabled: true } }
    )
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(result.current?.topCandidate?.candidateId).toBe('codex:default')

    // Close the picker (enabled false) and let the rescue window pass while it is shut.
    await act(async () => {
      rerender({ enabled: false })
    })
    expect(result.current).toBeNull()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000)
    })

    // Reopening must not surface the now-expired recommendation from cache.
    recommend.mockReturnValueOnce(new Promise(() => {}))
    await act(async () => {
      rerender({ enabled: true })
    })
    expect(result.current).toBeNull()
  })
})
