import { describe, expect, it } from 'vitest'
import type {
  PoolRuntimeSnapshot,
  RankedCandidate,
  RoutingDecisionSnapshot
} from '../../../../shared/agent-quota-routing-types'
import { indexQuotaRecommendations } from '@/hooks/useQuotaRoutingRecommendation'
import { resolveAgentRowRecommendation } from './agent-row-recommendation'

function candidate(overrides: Partial<RankedCandidate> & { candidateId: string }): RankedCandidate {
  return {
    agent: 'devin',
    profile: 'default',
    poolId: 'devin_sub',
    eligible: true,
    skipReasons: [],
    breakdown: null,
    summary: 'subscription · 67% left',
    ...overrides
  }
}

function pool(poolId: string): PoolRuntimeSnapshot {
  return {
    poolId,
    observedAt: 1,
    source: 'live_quota',
    isStale: false,
    primaryWindow: null,
    secondaryWindow: null,
    localBudgetUsedPercent: null,
    activeInFlight: 0,
    cooldownUntil: null,
    cooldownReason: null,
    recentErrorCount: 0
  }
}

function index(
  rankedCandidates: RankedCandidate[],
  selectedCandidateId: string | null
): ReturnType<typeof indexQuotaRecommendations> {
  const decision: RoutingDecisionSnapshot = {
    schemaVersion: 1,
    decisionId: 'dec',
    decidedAt: 1,
    mode: 'advisory',
    taskTier: 'standard',
    requiredCapabilities: [],
    selectedCandidateId,
    rankedCandidates,
    poolSnapshots: Object.fromEntries(
      rankedCandidates.map((entry) => [entry.poolId, pool(entry.poolId)])
    )
  }
  return indexQuotaRecommendations(decision)
}

const canApply = { canApplyModel: true }

describe.each([
  {
    name: 'top is the agent first candidate',
    ranked: [
      candidate({ candidateId: 'devin:proxy', modelId: 'deepseek-v4.1-flash' }),
      candidate({ candidateId: 'codex:deep', agent: 'codex', profile: 'deep', poolId: 'codex' })
    ],
    selected: 'devin:proxy'
  },
  {
    name: 'top is the agent second candidate (byAgent would name the first)',
    ranked: [
      candidate({
        candidateId: 'devin:proxy',
        poolId: 'devin_proxy',
        eligible: false,
        skipReasons: ['pool_concurrency_full'],
        summary: 'subscription · 0% left'
      }),
      candidate({ candidateId: 'devin:sub', modelId: 'deepseek-v4.1-flash', poolId: 'devin_sub' })
    ],
    selected: 'devin:sub'
  }
])('resolveAgentRowRecommendation ($name)', ({ ranked, selected }) => {
  const top = ranked.find((entry) => entry.candidateId === selected)!

  it('reports every surface from topCandidate', () => {
    const resolved = resolveAgentRowRecommendation('devin', index(ranked, selected), canApply)

    expect(resolved).toEqual({
      candidate: top,
      pool: pool(top.poolId),
      poolId: top.poolId,
      summary: top.summary,
      tooltip: `${top.candidateId} (${top.poolId}): ${top.summary}\nSource: live_quota`,
      launchModel: 'deepseek-v4.1-flash',
      appliedModel: 'deepseek-v4.1-flash'
    })
  })

  it('is a plain row for every other agent', () => {
    expect(resolveAgentRowRecommendation('codex', index(ranked, selected), canApply)).toBeNull()
  })
})

describe('resolveAgentRowRecommendation edge cases', () => {
  it('has no recommendation before the snapshot arrives or without a selected candidate', () => {
    const ranked = [candidate({ candidateId: 'devin:proxy', modelId: 'm' })]

    expect(resolveAgentRowRecommendation('devin', null, canApply)).toBeNull()
    expect(resolveAgentRowRecommendation('devin', index(ranked, null), canApply)).toBeNull()
  })

  it('keeps the recommended click path but names no model when the launch model is default', () => {
    const ranked = [candidate({ candidateId: 'codex:deep', agent: 'codex', profile: 'deep' })]

    const resolved = resolveAgentRowRecommendation('codex', index(ranked, 'codex:deep'), canApply)

    expect(resolved?.launchModel).toBe('default')
    expect(resolved?.appliedModel).toBeNull()
  })

  it('names no model on a consumer that cannot apply one', () => {
    const ranked = [candidate({ candidateId: 'devin:proxy', modelId: 'deepseek-v4.1-flash' })]

    const resolved = resolveAgentRowRecommendation('devin', index(ranked, 'devin:proxy'), {
      canApplyModel: false
    })

    expect(resolved?.appliedModel).toBeNull()
    expect(resolved?.poolId).toBe('devin_sub')
  })
})
