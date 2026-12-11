import { describe, expect, it } from 'vitest'
import {
  formatPoolHintTooltip,
  indexQuotaRecommendations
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
