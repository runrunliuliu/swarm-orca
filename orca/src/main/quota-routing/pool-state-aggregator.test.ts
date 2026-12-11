import { describe, expect, it } from 'vitest'
import type {
  AgentCandidateConfig,
  QuotaPoolConfig
} from '../../shared/agent-quota-routing-types'
import type { RateLimitState } from '../../shared/rate-limit-types'
import { DEFAULT_LAUNCH_RESERVATION_TTL_MS, PoolStateAggregator } from './pool-state-aggregator'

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
      getActiveAgentTerminals: () => [{ agent: 'codebuddy' }, { agent: 'pi', profile: 'proxy' }]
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
    expect(fresh.primaryWindow?.usedPercent).toBe(35)
    expect(fresh.secondaryWindow?.usedPercent).toBe(20)

    const stale = aggregator.collectSnapshots([CODEX_POOL], CANDIDATES, NOW + 45 * 60_000)
      .codex_primary
    expect(stale.source).toBe('live_quota')
    expect(stale.isStale).toBe(true)

    state = makeRateLimitState({ codex: null })
    const missing = aggregator.collectSnapshots([CODEX_POOL], CANDIDATES, NOW).codex_primary
    expect(missing.source).toBe('unknown')
    expect(missing.primaryWindow).toBeNull()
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
})
