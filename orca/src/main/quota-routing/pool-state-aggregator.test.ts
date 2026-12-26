import { describe, expect, it } from 'vitest'
import type { AgentCandidateConfig, QuotaPoolConfig } from '../../shared/agent-quota-routing-types'
import type { RateLimitState } from '../../shared/rate-limit-types'
import { DEFAULT_LAUNCH_RESERVATION_TTL_MS, PoolStateAggregator } from './pool-state-aggregator'
import type { ObservedPoolWindowRecord } from './observed-window-cache'

const NOW = 1_800_000_000_000

const SHARED_POOL: QuotaPoolConfig = {
  poolId: 'shared_free',
  label: 'Shared Free Pool',
  kind: 'rate_limit_only',
  costTier: 'free',
  maxConcurrency: 2,
  defaultCooldownSec: 120
}

const CODEX_POOL: QuotaPoolConfig = {
  poolId: 'codex_primary',
  label: 'Codex Primary',
  kind: 'window',
  costTier: 'subscription',
  maxConcurrency: 3,
  defaultCooldownSec: 120,
  rateLimitSource: { provider: 'codex', runtime: 'host' }
}

const CANDIDATES: AgentCandidateConfig[] = [
  {
    candidateId: 'codebuddy:free',
    agent: 'codebuddy',
    profile: 'default',
    poolId: 'shared_free',
    enabled: true,
    allowedTaskTiers: ['light', 'standard'],
    taskAffinity: { standard: 80 }
  },
  {
    candidateId: 'pi:proxy',
    agent: 'pi',
    profile: 'proxy',
    poolId: 'shared_free',
    enabled: true,
    allowedTaskTiers: ['light', 'standard'],
    taskAffinity: { standard: 75 }
  },
  {
    candidateId: 'codex:default',
    agent: 'codex',
    profile: 'default',
    poolId: 'codex_primary',
    enabled: true,
    allowedTaskTiers: ['light', 'standard', 'heavy'],
    taskAffinity: { standard: 90 }
  }
]

function makeRateLimitState(overrides: Partial<RateLimitState> = {}): RateLimitState {
  return {
    claude: null,
    codex: null,
    gemini: null,
    opencodeGo: null,
    kimi: null,
    antigravity: null,
    minimax: null,
    grok: null,
    cursor: null,
    zcode: null,
    minimaxCookieConfigured: false,
    minimaxApiKeyConfigured: false,
    opencodeGoApiKeyConfigured: false,
    grokAuthConfigured: false,
    cursorAuthConfigured: false,
    claudeTarget: { runtime: 'host', wslDistro: null },
    codexTarget: { runtime: 'host', wslDistro: null },
    inactiveClaudeAccounts: [],
    inactiveCodexAccounts: [],
    ...overrides
  }
}

describe('pool-state-aggregator', () => {
  it('aggregates active terminals across distinct agents sharing one poolId', () => {
    const aggregator = new PoolStateAggregator({
      getActiveAgentTerminals: () => [
        { agent: 'codebuddy', terminalHandle: 'same' },
        { agent: 'codebuddy', terminalHandle: 'same' },
        { agent: 'pi', profile: 'proxy' }
      ]
    })

    const snapshots = aggregator.collectSnapshots([SHARED_POOL, CODEX_POOL], CANDIDATES, NOW)
    expect(snapshots.shared_free.activeInFlight).toBe(2)
    expect(snapshots.shared_free.source).toBe('cooldown_only')
    expect(snapshots.codex_primary.activeInFlight).toBe(0)
  })

  it('adds 10-second launch reservations and expires them automatically', () => {
    const aggregator = new PoolStateAggregator({
      getActiveAgentTerminals: () => [{ agent: 'codebuddy' }]
    })

    aggregator.reserveLaunch('shared_free', NOW)
    expect(
      aggregator.collectSnapshots([SHARED_POOL], CANDIDATES, NOW + 5_000).shared_free.activeInFlight
    ).toBe(2)
    expect(
      aggregator.collectSnapshots(
        [SHARED_POOL],
        CANDIDATES,
        NOW + DEFAULT_LAUNCH_RESERVATION_TTL_MS
      ).shared_free.activeInFlight
    ).toBe(1)
  })

  it('releases launch reservations selectively by clientMutationId and clears the pool otherwise', () => {
    const aggregator = new PoolStateAggregator()

    aggregator.reserveLaunch('shared_free', NOW, 'bot_a')
    aggregator.reserveLaunch('shared_free', NOW, 'bot_b')
    aggregator.reserveLaunch('shared_free', NOW)
    expect(
      aggregator.collectSnapshots([SHARED_POOL], CANDIDATES, NOW).shared_free.activeInFlight
    ).toBe(3)

    aggregator.releaseLaunch('shared_free', 'bot_a', NOW)
    expect(
      aggregator.collectSnapshots([SHARED_POOL], CANDIDATES, NOW).shared_free.activeInFlight
    ).toBe(2)

    aggregator.releaseLaunch('shared_free', undefined, NOW)
    expect(
      aggregator.collectSnapshots([SHARED_POOL], CANDIDATES, NOW).shared_free.activeInFlight
    ).toBe(0)
  })

  it('sets, expires, and clears manual pool cooldowns', () => {
    const aggregator = new PoolStateAggregator()

    aggregator.setCooldown('shared_free', 120, 'manual', NOW)
    const active = aggregator.collectSnapshots([SHARED_POOL], CANDIDATES, NOW + 30_000).shared_free
    expect(active.cooldownUntil).toBe(NOW + 120_000)
    expect(active.cooldownReason).toBe('manual')

    expect(aggregator.clearCooldown('shared_free')).toBe(true)
    const cleared = aggregator.collectSnapshots([SHARED_POOL], CANDIDATES, NOW + 30_000).shared_free
    expect(cleared.cooldownUntil).toBeNull()
    expect(cleared.cooldownReason).toBeNull()

    aggregator.setCooldown('shared_free', 60, 'rate_limited', NOW)
    const expired = aggregator.collectSnapshots([SHARED_POOL], CANDIDATES, NOW + 60_000).shared_free
    expect(expired.cooldownUntil).toBeNull()
  })

  it('reads cached RateLimitService windows without network calls and marks stale or missing data accurately', () => {
    let state: RateLimitState | null = makeRateLimitState({
      codex: {
        provider: 'codex',
        session: {
          usedPercent: 35,
          windowMinutes: 300,
          resetsAt: NOW + 3_600_000,
          resetDescription: '1h'
        },
        weekly: {
          usedPercent: 20,
          windowMinutes: 10080,
          resetsAt: NOW + 86_400_000,
          resetDescription: '1d'
        },
        updatedAt: NOW - 60_000,
        error: null,
        status: 'ok'
      }
    })
    const aggregator = new PoolStateAggregator({
      getRateLimitState: () => state
    })

    const fresh = aggregator.collectSnapshots([CODEX_POOL], CANDIDATES, NOW).codex_primary
    expect(fresh.source).toBe('live_quota')
    expect(fresh.isStale).toBe(false)
    expect(fresh.observationIsAttributed).toBe(true)
    expect(fresh.primaryWindow?.usedPercent).toBe(35)
    expect(fresh.secondaryWindow?.usedPercent).toBe(20)

    const stale = aggregator.collectSnapshots(
      [CODEX_POOL],
      CANDIDATES,
      NOW + 45 * 60_000
    ).codex_primary
    expect(stale.source).toBe('live_quota')
    expect(stale.isStale).toBe(true)

    state = makeRateLimitState({ codex: null })
    const missing = aggregator.collectSnapshots([CODEX_POOL], CANDIDATES, NOW).codex_primary
    expect(missing.source).toBe('unknown')
    expect(missing.primaryWindow).toBeNull()
  })

  it('reports an agy refresh failure separately from agent errors before the first reading', () => {
    const pool: QuotaPoolConfig = {
      ...CODEX_POOL,
      poolId: 'agy',
      rateLimitSource: { provider: 'antigravity' }
    }
    const state = makeRateLimitState({
      antigravity: {
        provider: 'antigravity',
        session: null,
        weekly: null,
        updatedAt: NOW,
        error: 'timeout',
        status: 'error'
      }
    })
    const aggregator = new PoolStateAggregator({ getRateLimitState: () => state })
    expect(aggregator.collectSnapshots([pool], [], NOW).agy).toMatchObject({
      source: 'unknown',
      quotaError: 'timeout',
      recentErrorCount: 0
    })
  })

  it('ignores mismatched host/wsl runtime snapshots and marks expired resetsAt windows stale', () => {
    const rateState = makeRateLimitState({
      codex: {
        provider: 'codex',
        session: {
          usedPercent: 99,
          windowMinutes: 300,
          resetsAt: NOW - 1_000,
          resetDescription: 'now'
        },
        weekly: null,
        updatedAt: NOW - 10_000,
        error: null,
        status: 'ok'
      }
    })

    const wslMismatch = new PoolStateAggregator({
      getRateLimitState: () => rateState,
      getProviderRuntime: () => 'wsl'
    }).collectSnapshots([CODEX_POOL], CANDIDATES, NOW).codex_primary
    expect(wslMismatch.source).toBe('unknown')
    expect(wslMismatch.primaryWindow).toBeNull()

    const expiredReset = new PoolStateAggregator({
      getRateLimitState: () => rateState,
      getProviderRuntime: () => 'host'
    }).collectSnapshots([CODEX_POOL], CANDIDATES, NOW).codex_primary
    expect(expiredReset.source).toBe('unknown')
    expect(expiredReset.primaryWindow).toBeNull()

    const expiredPrimaryWithFreshWeekly = new PoolStateAggregator({
      getRateLimitState: () =>
        makeRateLimitState({
          codex: {
            ...rateState.codex!,
            weekly: {
              usedPercent: 99,
              windowMinutes: 10080,
              resetsAt: NOW + 86_400_000,
              resetDescription: '1d'
            }
          }
        }),
      getProviderRuntime: () => 'host'
    }).collectSnapshots([CODEX_POOL], CANDIDATES, NOW).codex_primary
    expect(expiredPrimaryWithFreshWeekly.source).toBe('live_quota')
    expect(expiredPrimaryWithFreshWeekly.isStale).toBe(false)
    expect(expiredPrimaryWithFreshWeekly.primaryWindow).toBeNull()
    expect(expiredPrimaryWithFreshWeekly.secondaryWindow?.usedPercent).toBe(99)
  })

  it('does not guess a pool by config order when an agent spans multiple pools without a default profile', () => {
    const multiPoolCandidates: AgentCandidateConfig[] = [
      {
        candidateId: 'pi:proxy',
        agent: 'pi',
        profile: 'proxy',
        poolId: 'shared_free',
        enabled: true,
        allowedTaskTiers: ['standard'],
        taskAffinity: { standard: 80 }
      },
      {
        candidateId: 'pi:official',
        agent: 'pi',
        profile: 'official',
        poolId: 'codex_primary',
        enabled: true,
        allowedTaskTiers: ['standard'],
        taskAffinity: { standard: 80 }
      }
    ]
    const aggregator = new PoolStateAggregator({
      getActiveAgentTerminals: () => [{ agent: 'pi' }]
    })
    const snapshots = aggregator.collectSnapshots(
      [SHARED_POOL, CODEX_POOL],
      multiPoolCandidates,
      NOW
    )
    expect(snapshots.shared_free.activeInFlight).toBe(0)
    expect(snapshots.codex_primary.activeInFlight).toBe(0)
  })

  it('attributes active terminals whose profile carries a modelId to the matching candidate pool', () => {
    const namedProfileCandidates: AgentCandidateConfig[] = [
      {
        candidateId: 'codex:deep',
        agent: 'codex',
        profile: 'deep',
        modelId: 'gpt-6.2-sol',
        poolId: 'codex_primary',
        enabled: true,
        allowedTaskTiers: ['heavy'],
        taskAffinity: { heavy: 98 }
      }
    ]
    const aggregator = new PoolStateAggregator({
      getActiveAgentTerminals: () => [{ agent: 'codex', profile: 'gpt-6.2-sol' }]
    })
    const snapshots = aggregator.collectSnapshots([CODEX_POOL], namedProfileCandidates, NOW)
    expect(snapshots.codex_primary.activeInFlight).toBe(1)
  })

  it('leaves a model unattributed when profile and modelId hits land in different pools', () => {
    const splitHitCandidates: AgentCandidateConfig[] = [
      {
        candidateId: 'devin:free',
        agent: 'devin',
        profile: 'm-x',
        poolId: 'shared_free',
        enabled: true,
        allowedTaskTiers: ['standard'],
        taskAffinity: { standard: 80 }
      },
      {
        candidateId: 'devin:plan',
        agent: 'devin',
        profile: 'other',
        modelId: 'm-x',
        poolId: 'codex_primary',
        enabled: true,
        allowedTaskTiers: ['standard'],
        taskAffinity: { standard: 80 }
      }
    ]
    const aggregator = new PoolStateAggregator({
      getActiveAgentTerminals: () => [{ agent: 'devin', profile: 'm-x' }]
    })
    const snapshots = aggregator.collectSnapshots(
      [SHARED_POOL, CODEX_POOL],
      splitHitCandidates,
      NOW
    )
    expect(snapshots.shared_free.activeInFlight).toBe(0)
    expect(snapshots.codex_primary.activeInFlight).toBe(0)
  })

  it('leaves a model unattributed when same agent+profile candidates span two pools', () => {
    const duplicatedCandidates: AgentCandidateConfig[] = [
      {
        candidateId: 'devin:a',
        agent: 'devin',
        profile: 'swe-2-flash',
        poolId: 'shared_free',
        enabled: true,
        allowedTaskTiers: ['standard'],
        taskAffinity: { standard: 80 }
      },
      {
        candidateId: 'devin:b',
        agent: 'devin',
        profile: 'swe-2-flash',
        poolId: 'codex_primary',
        enabled: true,
        allowedTaskTiers: ['standard'],
        taskAffinity: { standard: 80 }
      }
    ]
    const aggregator = new PoolStateAggregator({
      getActiveAgentTerminals: () => [{ agent: 'devin', profile: 'swe-2-flash' }]
    })
    const snapshots = aggregator.collectSnapshots(
      [SHARED_POOL, CODEX_POOL],
      duplicatedCandidates,
      NOW
    )
    expect(snapshots.shared_free.activeInFlight).toBe(0)
    expect(snapshots.codex_primary.activeInFlight).toBe(0)
  })

  it('marks observed windows attributed only for one shared non-empty source', () => {
    const WINDOW_POOL: QuotaPoolConfig = {
      poolId: 'devin_plan',
      label: 'Devin Plan',
      kind: 'window',
      costTier: 'subscription',
      maxConcurrency: 2,
      defaultCooldownSec: 60
    }
    const observed = {
      observedAt: NOW,
      primaryWindow: { usedPercent: 50, windowMinutes: 1_440, resetsAt: NOW + 60_000 },
      secondaryWindow: { usedPercent: 77, windowMinutes: 10_080, resetsAt: NOW + 120_000 }
    }
    const snapshotFor = (record: ObservedPoolWindowRecord) =>
      new PoolStateAggregator({
        getObservedWindow: (_poolId, _now) => record
      }).collectSnapshots([WINDOW_POOL], [], NOW).devin_plan

    // A pool with no rateLimitSource/softBudget must keep live_quota from the
    // observed window — the trailing branch used to overwrite it.
    const plain = snapshotFor(observed)
    expect(plain.source).toBe('live_quota')
    expect(plain.observationIsAttributed).toBe(false)

    const same = snapshotFor({
      ...observed,
      primarySource: 'local|pty-1|sess-1',
      secondarySource: 'local|pty-1|sess-1'
    })
    expect(same.observationIsAttributed).toBe(true)

    const mixed = snapshotFor({
      ...observed,
      primarySource: 'local|pty-1|sess-1',
      secondarySource: 'local|pty-2|sess-2'
    })
    expect(mixed.observationIsAttributed).toBe(false)

    const partial = snapshotFor({ ...observed, primarySource: 'local|pty-1|sess-1' })
    expect(partial.observationIsAttributed).toBe(false)
  })

  it('skips restoredUnconfirmed terminals so restarts never count stale working states', () => {
    const aggregator = new PoolStateAggregator({
      getActiveAgentTerminals: () => [
        { agent: 'codebuddy', restoredUnconfirmed: true },
        { agent: 'codebuddy' }
      ]
    })
    const snapshots = aggregator.collectSnapshots([SHARED_POOL], CANDIDATES, NOW)
    expect(snapshots.shared_free.activeInFlight).toBe(1)
  })
})

describe('pool-state-aggregator devin model resolution', () => {
  const DEVIN_FREE_POOL: QuotaPoolConfig = {
    poolId: 'devin_free',
    label: 'Devin Free',
    kind: 'rate_limit_only',
    costTier: 'free',
    maxConcurrency: 2,
    defaultCooldownSec: 60
  }
  const DEVIN_PLAN_POOL: QuotaPoolConfig = {
    poolId: 'devin_plan',
    label: 'Devin Plan',
    kind: 'rate_limit_only',
    costTier: 'subscription',
    maxConcurrency: 2,
    defaultCooldownSec: 60
  }
  const DEVIN_POOLS = [DEVIN_FREE_POOL, DEVIN_PLAN_POOL]
  const DEVIN_CANDIDATES: AgentCandidateConfig[] = [
    {
      candidateId: 'devin:free-flash',
      agent: 'devin',
      profile: 'swe-2-flash',
      poolId: 'devin_free',
      enabled: true,
      allowedTaskTiers: ['light', 'standard'],
      taskAffinity: { standard: 80 }
    },
    {
      candidateId: 'devin:plan-neon',
      agent: 'devin',
      profile: 'gemini-4-neon',
      poolId: 'devin_plan',
      enabled: true,
      allowedTaskTiers: ['light', 'standard'],
      taskAffinity: { standard: 80 }
    }
  ]
  const devinTerminal = {
    agent: 'devin',
    providerSessionId: 'shade-aries',
    connectionId: null
  }
  const catalogResolver = {
    resolveTerminalModel: () => 'swe-2-flash-medium',
    resolveModelFamily: (model: string) => (model === 'swe-2-flash-medium' ? 'swe-2-flash' : null)
  }

  it('attributes a profile-less devin terminal through variant→family resolution', () => {
    const aggregator = new PoolStateAggregator({
      getActiveAgentTerminals: () => [devinTerminal],
      agentModelResolver: catalogResolver
    })
    const snapshots = aggregator.collectSnapshots(DEVIN_POOLS, DEVIN_CANDIDATES, NOW)
    expect(snapshots.devin_free.activeInFlight).toBe(1)
    expect(snapshots.devin_plan.activeInFlight).toBe(0)
  })

  it('prefers an exact variant-id profile over family resolution', () => {
    const variantCandidates: AgentCandidateConfig[] = [
      {
        candidateId: 'devin:variant',
        agent: 'devin',
        profile: 'swe-2-flash-medium',
        poolId: 'devin_plan',
        enabled: true,
        allowedTaskTiers: ['standard'],
        taskAffinity: { standard: 80 }
      }
    ]
    const aggregator = new PoolStateAggregator({
      getActiveAgentTerminals: () => [devinTerminal],
      agentModelResolver: catalogResolver
    })
    const snapshots = aggregator.collectSnapshots([DEVIN_PLAN_POOL], variantCandidates, NOW)
    expect(snapshots.devin_plan.activeInFlight).toBe(1)
  })

  it('stays unattributed on a catalog miss or conflicting mapping', () => {
    const aggregator = new PoolStateAggregator({
      getActiveAgentTerminals: () => [devinTerminal],
      agentModelResolver: {
        resolveTerminalModel: () => 'swe-2-flash-medium',
        resolveModelFamily: () => null
      }
    })
    const snapshots = aggregator.collectSnapshots(DEVIN_POOLS, DEVIN_CANDIDATES, NOW)
    expect(snapshots.devin_free.activeInFlight).toBe(0)
    expect(snapshots.devin_plan.activeInFlight).toBe(0)
  })

  it('does not prefix-match: swe-2 config never claims swe-2-flash-medium', () => {
    const swe2Only: AgentCandidateConfig[] = [
      {
        candidateId: 'devin:swe2',
        agent: 'devin',
        profile: 'swe-2',
        poolId: 'devin_free',
        enabled: true,
        allowedTaskTiers: ['standard'],
        taskAffinity: { standard: 80 }
      }
    ]
    const aggregator = new PoolStateAggregator({
      getActiveAgentTerminals: () => [devinTerminal],
      agentModelResolver: catalogResolver
    })
    const snapshots = aggregator.collectSnapshots([DEVIN_FREE_POOL], swe2Only, NOW)
    expect(snapshots.devin_free.activeInFlight).toBe(0)
  })

  it('publishes configured admissionWindows on PoolRuntimeSnapshot when admission.windows is set', () => {
    const devinWithAdmission: QuotaPoolConfig = {
      ...DEVIN_PLAN_POOL,
      kind: 'window',
      admission: {
        windows: [
          { windowMinutes: 1_440, userReservePercent: 30, taskBufferPercent: 15 },
          { windowMinutes: 10_080, userReservePercent: 30, taskBufferPercent: 5 }
        ]
      }
    }
    const aggregator = new PoolStateAggregator({
      getObservedWindow: () => ({
        observedAt: NOW,
        primaryWindow: { usedPercent: 10, windowMinutes: 1_440, resetsAt: NOW + 3_600_000 },
        secondaryWindow: { usedPercent: 20, windowMinutes: 10_080, resetsAt: NOW + 86_400_000 },
        primarySource: 'local|pty-1|sess-1',
        secondarySource: 'local|pty-1|sess-1'
      }),
      getPoolActivityEvidence: () => ({
        byPool: new Map(),
        poolsWithUnattributedRows: new Set()
      })
    })
    const snapshots = aggregator.collectSnapshots([devinWithAdmission, DEVIN_FREE_POOL], [], NOW)
    expect(snapshots.devin_plan.admission).toEqual({ status: 'admitted' })
    expect(snapshots.devin_plan.admissionWindows).toEqual([
      { windowMinutes: 1_440, userReservePercent: 30, taskBufferPercent: 15 },
      { windowMinutes: 10_080, userReservePercent: 30, taskBufferPercent: 5 }
    ])
    expect(snapshots.devin_free.admissionWindows).toBeUndefined()
  })
})

describe('pool-state-aggregator daily softBudget across midnight (issue #377)', () => {
  const AFTER_MIDNIGHT = new Date(2026, 11, 20, 0, 1, 0).getTime()
  const QUIET_EVIDENCE = () => ({
    byPool: new Map(),
    poolsWithUnattributedRows: new Set<string>()
  })
  const DAILY_DEVIN_POOL: QuotaPoolConfig = {
    poolId: 'devin_free_models',
    label: 'Devin Free',
    kind: 'rate_limit_only',
    costTier: 'free',
    maxConcurrency: 2,
    defaultCooldownSec: 60,
    softBudget: { window: 'daily', usageProvider: 'devin', maxTokens: 1_000_000 },
    admission: { softBudget: { maxUsedPercent: 90, inFlightTaskPercent: 5 } }
  }

  it('admits a daily softBudget pool at 0% local_budget when today has 0 records from a healthy reader', () => {
    const aggregator = new PoolStateAggregator({
      getPoolActivityEvidence: QUIET_EVIDENCE,
      getDevinUsageReader: () => ({
        getScanState: () => ({
          enabled: true,
          lastScanCompletedAt: AFTER_MIDNIGHT,
          lastScanError: null,
          hasAnyData: false
        }),
        getCachedDailyAggregates: () => []
      })
    })
    const snapshot = aggregator.collectSnapshots([DAILY_DEVIN_POOL], [], AFTER_MIDNIGHT)
      .devin_free_models
    expect(snapshot.source).toBe('local_budget')
    expect(snapshot.localBudgetUsedPercent).toBe(0)
    expect(snapshot.localBudgetFreshness).toBe('fresh')
    expect(snapshot.admission).toEqual({ status: 'admitted' })
  })

  it('fails closed with quota_unobserved when the usage reader throws or is unavailable', () => {
    const throwing = new PoolStateAggregator({
      getPoolActivityEvidence: QUIET_EVIDENCE,
      getDevinUsageReader: () => {
        throw new Error('reader unavailable')
      }
    }).collectSnapshots([DAILY_DEVIN_POOL], [], AFTER_MIDNIGHT).devin_free_models
    expect(throwing.source).toBe('unknown')
    expect(throwing.localBudgetUsedPercent).toBeNull()
    expect(throwing.admission).toMatchObject({ status: 'held', reason: 'quota_unobserved' })

    const errored = new PoolStateAggregator({
      getPoolActivityEvidence: QUIET_EVIDENCE,
      getDevinUsageReader: () => ({
        getScanState: () => ({
          enabled: true,
          lastScanCompletedAt: AFTER_MIDNIGHT,
          lastScanError: 'EACCES',
          hasAnyData: false
        }),
        getCachedDailyAggregates: () => []
      })
    }).collectSnapshots([DAILY_DEVIN_POOL], [], AFTER_MIDNIGHT).devin_free_models
    expect(errored.source).toBe('unknown')
    expect(errored.localBudgetUsedPercent).toBeNull()
    expect(errored.admission).toMatchObject({ status: 'held', reason: 'quota_unobserved' })
  })
})
