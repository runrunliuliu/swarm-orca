// @vitest-environment happy-dom

import { beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  PoolRuntimeSnapshot,
  RankedCandidate,
  RoutingDecisionSnapshot
} from '../../../../shared/agent-quota-routing-types'
import type { TuiAgent } from '../../../../shared/tui-agent'
import { indexQuotaRecommendations } from '@/hooks/useQuotaRoutingRecommendation'
import type { IndexedQuotaRecommendations } from '@/hooks/useQuotaRoutingRecommendation'
import type { TabAgentLaunchOption } from './tab-agent-launch-options'

const { routeMock, runtimeEnvironmentIdMock, reserveLaunchMock } = vi.hoisted(() => {
  const routeMock: { current: string } = { current: 'terminal-tui' }
  const runtimeEnvironmentIdMock: { current: string | null } = { current: null }
  return { routeMock, runtimeEnvironmentIdMock, reserveLaunchMock: vi.fn(() => Promise.resolve()) }
})

vi.mock('@/store', () => ({
  useAppStore: { getState: () => ({}) }
}))

vi.mock('@/lib/worktree-runtime-owner', () => ({
  getRuntimeEnvironmentIdForWorktree: () => runtimeEnvironmentIdMock.current
}))

vi.mock('@/lib/agent-session-launch-plan', () => ({
  planAgentSessionLaunch: () => ({ route: routeMock.current })
}))

import {
  reserveTabAgentRecommendationPool,
  resolveTabAgentLaunch,
  resolveTabAgentRowRecommendation,
  toTabAgentActiveOption
} from './tab-agent-launch-recommendation'

const WORKTREE_ID = 'wt-local'

function candidate(
  overrides: Partial<RankedCandidate> & { candidateId: string; agent: TuiAgent }
): RankedCandidate {
  return {
    profile: 'default',
    poolId: `${overrides.agent}_pool`,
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

function recommendations(
  rankedCandidates: RankedCandidate[],
  selectedCandidateId: string | null
): IndexedQuotaRecommendations {
  const decision: RoutingDecisionSnapshot = {
    schemaVersion: 1,
    decisionId: 'dec',
    decidedAt: Date.now(),
    mode: 'advisory',
    taskTier: 'standard',
    requiredCapabilities: [],
    selectedCandidateId,
    rankedCandidates,
    poolSnapshots: Object.fromEntries(
      rankedCandidates.map((entry) => [entry.poolId, pool(entry.poolId)])
    )
  }
  return indexQuotaRecommendations(decision)!
}

const TOP_DEVIN = candidate({
  candidateId: 'devin:sub',
  agent: 'devin',
  modelId: 'deepseek-v4.1-flash'
})

beforeEach(() => {
  routeMock.current = 'terminal-tui'
  runtimeEnvironmentIdMock.current = null
  Object.assign(window, { api: { quotaRouting: { reserveLaunch: reserveLaunchMock } } })
  reserveLaunchMock.mockClear()
})

describe('resolveTabAgentRowRecommendation', () => {
  it('decorates only the topCandidate row, never another candidate of the same agent', () => {
    const indexed = recommendations(
      [
        candidate({
          candidateId: 'devin:proxy',
          agent: 'devin',
          poolId: 'devin_proxy',
          eligible: false,
          skipReasons: ['pool_concurrency_full'],
          summary: 'subscription · 0% left'
        }),
        TOP_DEVIN
      ],
      'devin:sub'
    )

    expect(resolveTabAgentRowRecommendation('devin', indexed, WORKTREE_ID)?.poolId).toBe(
      'devin_pool'
    )
    expect(resolveTabAgentRowRecommendation('codex', indexed, WORKTREE_ID)).toBeNull()
  })

  it('returns null without a snapshot or a selected candidate', () => {
    expect(resolveTabAgentRowRecommendation('devin', null, WORKTREE_ID)).toBeNull()
    expect(
      resolveTabAgentRowRecommendation('devin', recommendations([TOP_DEVIN], null), WORKTREE_ID)
    ).toBeNull()
  })

  it('applies the model on a terminal launch for an agent whose catalog emits launch args', () => {
    const indexed = recommendations([TOP_DEVIN], 'devin:sub')

    const resolved = resolveTabAgentRowRecommendation('devin', indexed, WORKTREE_ID)

    expect(resolved?.appliedModel).toBe('deepseek-v4.1-flash')
    expect(resolved?.launchModel).toBe('deepseek-v4.1-flash')
  })

  it('names no model on the structured route, whose seed comes from saved settings', () => {
    routeMock.current = 'structured-native-chat'
    const claudeTop = candidate({
      candidateId: 'claude:opus',
      agent: 'claude',
      modelId: 'claude-opus-4-5'
    })
    const indexed = recommendations([claudeTop], 'claude:opus')

    const resolved = resolveTabAgentRowRecommendation('claude', indexed, WORKTREE_ID)

    expect(resolved).not.toBeNull()
    expect(resolved?.appliedModel).toBeNull()
    expect(resolveTabAgentLaunch('claude', indexed, WORKTREE_ID).model).toBeNull()
  })

  it('names no model for an agent without a session-option catalog', () => {
    const aiderTop = candidate({
      candidateId: 'aider:default',
      agent: 'aider',
      profile: 'default'
    })
    const indexed = recommendations([aiderTop], 'aider:default')

    const resolved = resolveTabAgentRowRecommendation('aider', indexed, WORKTREE_ID)

    expect(resolved?.appliedModel).toBeNull()
  })

  it('names no model when the launch would publish to a paired runtime host', () => {
    runtimeEnvironmentIdMock.current = 'env-remote'
    const indexed = recommendations([TOP_DEVIN], 'devin:sub')

    expect(resolveTabAgentRowRecommendation('devin', indexed, WORKTREE_ID)?.appliedModel).toBeNull()
  })
})

describe('resolveTabAgentLaunch', () => {
  it('hands the displayed appliedModel to the launch', () => {
    const indexed = recommendations([TOP_DEVIN], 'devin:sub')

    const launch = resolveTabAgentLaunch('devin', indexed, WORKTREE_ID)

    expect(launch.recommendation?.poolId).toBe('devin_pool')
    expect(launch.model).toBe('deepseek-v4.1-flash')
  })

  it('falls back to the configured launch when the P0 rescue window already closed', () => {
    const expired = candidate({
      candidateId: 'devin:sub',
      agent: 'devin',
      modelId: 'deepseek-v4.1-flash',
      priority: {
        level: 'P0',
        windowMinutes: 300,
        resetsAt: Date.now(),
        effectiveRemainingPercent: 90,
        validUntil: Date.now() - 1
      }
    })
    const indexed = recommendations([expired], 'devin:sub')

    const launch = resolveTabAgentLaunch('devin', indexed, WORKTREE_ID)

    expect(launch.recommendation).toBeNull()
    expect(launch.model).toBeNull()
  })

  it('honours the shared decision deadline set by another candidate’s P0 window', () => {
    const expiredRescue = candidate({
      candidateId: 'codex:rescue',
      agent: 'codex',
      poolId: 'codex_pool',
      priority: {
        level: 'P0',
        windowMinutes: 300,
        resetsAt: Date.now() - 60_000,
        effectiveRemainingPercent: 80,
        validUntil: Date.now() - 1
      }
    })
    const indexed = recommendations([TOP_DEVIN, expiredRescue], 'devin:sub')

    const launch = resolveTabAgentLaunch('devin', indexed, WORKTREE_ID)

    expect(launch.recommendation).toBeNull()
    expect(launch.model).toBeNull()
  })

  it('keeps the model while the P0 window is still open', () => {
    const live = candidate({
      candidateId: 'devin:sub',
      agent: 'devin',
      modelId: 'deepseek-v4.1-flash',
      priority: {
        level: 'P0',
        windowMinutes: 300,
        resetsAt: Date.now() + 60_000,
        effectiveRemainingPercent: 90,
        validUntil: Date.now() + 60_000
      }
    })
    const indexed = recommendations([live], 'devin:sub')

    expect(resolveTabAgentLaunch('devin', indexed, WORKTREE_ID).model).toBe('deepseek-v4.1-flash')
  })
})

describe('reserveTabAgentRecommendationPool', () => {
  it('reserves the displayed pool once per launch', () => {
    const indexed = recommendations([TOP_DEVIN], 'devin:sub')

    reserveTabAgentRecommendationPool(
      resolveTabAgentLaunch('devin', indexed, WORKTREE_ID).recommendation
    )

    expect(reserveLaunchMock).toHaveBeenCalledWith('devin_pool')
  })

  it('is a no-op without a recommendation or quota bridge', () => {
    reserveTabAgentRecommendationPool(null)
    Object.assign(window, { api: undefined })
    const indexed = recommendations([TOP_DEVIN], 'devin:sub')
    expect(() =>
      reserveTabAgentRecommendationPool(
        resolveTabAgentRowRecommendation('devin', indexed, WORKTREE_ID)
      )
    ).not.toThrow()
  })
})

describe('toTabAgentActiveOption', () => {
  const option: TabAgentLaunchOption = { agent: 'devin', aliases: ['devin'], label: 'Devin' }

  it('attaches the recommendation and pool hint to agent rows', () => {
    const indexed = recommendations(
      [
        TOP_DEVIN,
        candidate({
          candidateId: 'codex:deep',
          agent: 'codex',
          poolId: 'codex_pool',
          eligible: false,
          skipReasons: ['pool_cooldown'],
          summary: 'subscription · cooling down'
        })
      ],
      'devin:sub'
    )

    const devinRow = toTabAgentActiveOption(option, indexed, WORKTREE_ID)
    const codexRow = toTabAgentActiveOption(
      { agent: 'codex', aliases: ['codex'], label: 'Codex' },
      indexed,
      WORKTREE_ID
    )

    expect(devinRow.kind).toBe('agent')
    if (devinRow.kind === 'agent') {
      expect(devinRow.recommendation?.poolId).toBe('devin_pool')
    }
    if (codexRow.kind === 'agent') {
      expect(codexRow.recommendation).toBeNull()
      expect(codexRow.quotaHint?.isCooldownOrFull).toBe(true)
    }
  })
})
