import { describe, expect, it } from 'vitest'
import type { PoolRuntimeSnapshot, QuotaPoolConfig } from '../../shared/agent-quota-routing-types'
import {
  advancePoolActivityState,
  evaluateManualActivity,
  evaluatePoolAdmission,
  initialPoolActivityState,
  MANUAL_IDLE_COOLDOWN_MS,
  MANUAL_INPUT_PENDING_MS,
  MANUAL_OUTPUT_QUIET_MS
} from './pool-admission'

const NOW = 1_800_000_000_000

function pool(overrides: Partial<QuotaPoolConfig> = {}): QuotaPoolConfig {
  return {
    poolId: 'pool_a',
    label: 'Pool A',
    kind: 'window',
    costTier: 'subscription',
    maxConcurrency: 2,
    defaultCooldownSec: 60,
    admission: {
      windows: [
        { windowMinutes: 300, userReservePercent: 30, taskBufferPercent: 15 },
        { windowMinutes: 10080, userReservePercent: 30, taskBufferPercent: 8 }
      ]
    },
    ...overrides
  }
}

function window(usedPercent: number, windowMinutes: number) {
  return { usedPercent, windowMinutes, resetsAt: null }
}

function snapshot(overrides: Partial<PoolRuntimeSnapshot> = {}): PoolRuntimeSnapshot {
  return {
    poolId: 'pool_a',
    observedAt: NOW,
    source: 'live_quota',
    isStale: false,
    primaryWindow: window(50, 300),
    secondaryWindow: window(50, 10080),
    localBudgetUsedPercent: null,
    activeInFlight: 0,
    cooldownUntil: null,
    cooldownReason: null,
    recentErrorCount: 0,
    ...overrides
  }
}

const QUIET = initialPoolActivityState()

describe('evaluatePoolAdmission', () => {
  it('admits when every configured window keeps reserve + buffer', () => {
    const verdict = evaluatePoolAdmission(pool(), snapshot(), QUIET, NOW)
    expect(verdict).toEqual({ status: 'admitted' })
  })

  it('holds when the short window passes but the week window is short', () => {
    // 5h window: 50% used -> 50 remaining >= 30+15. Week window: 90% used ->
    // 10 remaining < 30+8. The fine short window must not mask the long one.
    const snap = snapshot({ secondaryWindow: window(90, 10080) })
    const verdict = evaluatePoolAdmission(pool(), snap, QUIET, NOW)
    expect(verdict).toMatchObject({ status: 'held', reason: 'window_insufficient' })
  })

  it('matches windows by period, not slot — a primary/secondary swap cannot evade the long-window reserve', () => {
    const snap = snapshot({
      primaryWindow: window(90, 10080),
      secondaryWindow: window(50, 300)
    })
    const verdict = evaluatePoolAdmission(pool(), snap, QUIET, NOW)
    expect(verdict).toMatchObject({ status: 'held', reason: 'window_insufficient' })
  })

  it('holds a reset window until a fresh observation arrives', () => {
    const expiring = { ...window(55, 300), resetsAt: NOW }
    const snap = snapshot({ observedAt: NOW - 1, primaryWindow: expiring })
    expect(evaluatePoolAdmission(pool(), snap, QUIET, NOW - 1).status).toBe('admitted')
    expect(evaluatePoolAdmission(pool(), snap, QUIET, NOW).status).toBe('held')
    expect(evaluatePoolAdmission(pool(), snapshot(), QUIET, NOW).status).toBe('admitted')
  })

  it('counts in-flight tasks against the window reserve', () => {
    // activeInFlight is terminals + launch reservations: an upper bound on
    // unreflected consumption, applied to each window independently.
    const snap = snapshot({ activeInFlight: 2 })
    // 5h: required 30+15+2*15=75 > remaining 50 -> held on the short window too.
    const verdict = evaluatePoolAdmission(
      pool({
        admission: {
          windows: [
            {
              windowMinutes: 300,
              userReservePercent: 30,
              taskBufferPercent: 15,
              inFlightTaskPercent: 15
            }
          ]
        }
      }),
      snap,
      QUIET,
      NOW
    )
    expect(verdict).toMatchObject({ status: 'held', reason: 'window_insufficient' })
  })

  it('holds on missing, stale and unattributed quota data', () => {
    expect(
      evaluatePoolAdmission(pool(), snapshot({ secondaryWindow: null }), QUIET, NOW)
    ).toMatchObject({ status: 'held', reason: 'window_missing' })
    expect(evaluatePoolAdmission(pool(), snapshot({ isStale: true }), QUIET, NOW)).toMatchObject({
      status: 'held',
      reason: 'window_stale'
    })
    expect(
      evaluatePoolAdmission(pool(), snapshot({ source: 'local_budget' }), QUIET, NOW)
    ).toMatchObject({ status: 'held', reason: 'quota_unobserved' })
    expect(
      evaluatePoolAdmission(pool(), snapshot({ observationIsAttributed: false }), QUIET, NOW)
    ).toMatchObject({ status: 'held', reason: 'quota_unobserved' })
  })

  it('holds when manual-activity evidence is unavailable — never opts out', () => {
    const verdict = evaluatePoolAdmission(pool(), snapshot(), null, NOW)
    expect(verdict).toMatchObject({ status: 'held', reason: 'activity_unverified' })
  })

  it('a pool without admission config is admitted here; the auto ranker owns the unconfigured hold', () => {
    const verdict = evaluatePoolAdmission(pool({ admission: undefined }), snapshot(), null, NOW)
    expect(verdict).toEqual({ status: 'admitted' })
  })
})

describe('manual activity state machine', () => {
  it.each([null, NOW - 1, NOW])(
    'releases input without later output (%s) after grace and cooldown',
    (outputAt) => {
      const state = { ...initialPoolActivityState(), ptyActivity: [{ inputAt: NOW, outputAt }] }
      const quietAt = NOW + MANUAL_INPUT_PENDING_MS
      const eligibleAt = quietAt + MANUAL_IDLE_COOLDOWN_MS
      expect(evaluateManualActivity(state, quietAt - 1)).toEqual({
        held: true,
        reason: 'manual_activity',
        until: null
      })
      expect(evaluateManualActivity(state, quietAt)).toEqual({
        held: true,
        reason: 'manual_cooldown',
        until: eligibleAt
      })
      expect(evaluateManualActivity(state, eligibleAt).held).toBe(false)
    }
  )

  it('extends activity with each new output and cools down from the last quiet point', () => {
    const observe = (outputAt: number) => ({
      nonAutoAgentActive: false,
      ptyActivity: [{ inputAt: NOW, outputAt }]
    })
    const firstOutput = NOW + 1
    let state = advancePoolActivityState(
      initialPoolActivityState(),
      observe(firstOutput),
      firstOutput
    )
    const latestOutput = firstOutput + MANUAL_OUTPUT_QUIET_MS - 1
    expect(evaluateManualActivity(state, latestOutput).reason).toBe('manual_activity')
    state = advancePoolActivityState(state, observe(latestOutput), latestOutput)
    const quietAt = latestOutput + MANUAL_OUTPUT_QUIET_MS
    expect(evaluateManualActivity(state, quietAt - 1).reason).toBe('manual_activity')
    expect(evaluateManualActivity(state, quietAt)).toEqual({
      held: true,
      reason: 'manual_cooldown',
      until: quietAt + MANUAL_IDLE_COOLDOWN_MS
    })
  })

  it('cannot corroborate input with output from a different PTY', () => {
    const now = NOW + MANUAL_INPUT_PENDING_MS + MANUAL_IDLE_COOLDOWN_MS
    const state = {
      ...initialPoolActivityState(),
      ptyActivity: [
        { inputAt: NOW, outputAt: null },
        { inputAt: null, outputAt: now }
      ]
    }
    expect(evaluateManualActivity(state, now).held).toBe(false)
  })

  it('drops the quiet point of a PTY missing from the latest observation', () => {
    const facts = { nonAutoAgentActive: false, ptyActivity: [{ inputAt: NOW, outputAt: NOW + 1 }] }
    const state = advancePoolActivityState(initialPoolActivityState(), facts, NOW + 1)
    const now = NOW + 2
    const gone = advancePoolActivityState(state, { ...facts, ptyActivity: [] }, now)
    expect(evaluateManualActivity(gone, now).held).toBe(false)
  })

  it('uses the agent end for cooldown when it follows the PTY quiet point', () => {
    // Agent ended recently; input is older. Cooldown must wait for the agent end.
    const agentEnd = NOW - 60_000
    const state = {
      nonAutoAgentActive: false,
      nonAutoAgentEndedAt: agentEnd,
      ptyActivity: [{ inputAt: NOW - 30 * 60_000, outputAt: null }]
    }
    const eligibleAt = agentEnd + MANUAL_IDLE_COOLDOWN_MS
    expect(evaluateManualActivity(state, eligibleAt - 1)).toMatchObject({
      held: true,
      reason: 'manual_cooldown'
    })
    expect(evaluateManualActivity(state, eligibleAt)).toMatchObject({ held: false })
  })

  it('an active non-auto agent holds regardless of input recency', () => {
    const state = {
      nonAutoAgentActive: true,
      nonAutoAgentEndedAt: null,
      ptyActivity: []
    }
    expect(evaluateManualActivity(state, NOW)).toMatchObject({
      held: true,
      reason: 'manual_activity'
    })
  })

  it('stamps the agent end at the first observation where it is gone', () => {
    const active = advancePoolActivityState(
      initialPoolActivityState(),
      { nonAutoAgentActive: true, ptyActivity: [] },
      NOW - 1000
    )
    expect(active.nonAutoAgentActive).toBe(true)
    const gone = advancePoolActivityState(
      active,
      { nonAutoAgentActive: false, ptyActivity: [] },
      NOW
    )
    expect(gone.nonAutoAgentEndedAt).toBe(NOW)
  })
})

describe('evaluatePoolAdmission softBudget ceiling (issue #324)', () => {
  const SOFT_POOL = pool({
    kind: 'credits',
    rateLimitSource: undefined,
    admission: { softBudget: { maxUsedPercent: 90, inFlightTaskPercent: 5 } },
    softBudget: { window: 'daily', usageProvider: 'pi', maxCostUsd: 5 }
  })

  function softSnapshot(overrides: Partial<PoolRuntimeSnapshot> = {}): PoolRuntimeSnapshot {
    return snapshot({
      source: 'local_budget',
      primaryWindow: null,
      secondaryWindow: null,
      localBudgetUsedPercent: 40,
      localBudgetFreshness: 'fresh',
      ...overrides
    })
  }

  it('admits below the ceiling and counts in-flight tasks', () => {
    expect(evaluatePoolAdmission(SOFT_POOL, softSnapshot(), QUIET, NOW)).toEqual({
      status: 'admitted'
    })
    // 40% used + 10 in-flight × 5% = 90% → at the ceiling, held.
    expect(
      evaluatePoolAdmission(SOFT_POOL, softSnapshot({ activeInFlight: 10 }), QUIET, NOW)
    ).toMatchObject({ status: 'held', reason: 'soft_budget_exhausted' })
    expect(
      evaluatePoolAdmission(SOFT_POOL, softSnapshot({ localBudgetUsedPercent: 95 }), QUIET, NOW)
    ).toMatchObject({ status: 'held', reason: 'soft_budget_exhausted' })
  })

  it('fails closed without a usage reading, pool budget, or fresh observation', () => {
    expect(
      evaluatePoolAdmission(SOFT_POOL, softSnapshot({ localBudgetUsedPercent: null }), QUIET, NOW)
    ).toMatchObject({ status: 'held', reason: 'quota_unobserved' })
    const noPoolBudget = pool({
      ...SOFT_POOL,
      softBudget: undefined
    })
    expect(evaluatePoolAdmission(noPoolBudget, softSnapshot(), QUIET, NOW)).toMatchObject({
      status: 'held',
      reason: 'quota_unobserved'
    })
    expect(
      evaluatePoolAdmission(SOFT_POOL, softSnapshot({ isStale: true }), QUIET, NOW)
    ).toMatchObject({ status: 'held', reason: 'window_stale' })
    expect(
      evaluatePoolAdmission(SOFT_POOL, softSnapshot({ observedAt: NOW + 1 }), QUIET, NOW)
    ).toMatchObject({ status: 'held', reason: 'quota_unobserved' })
  })

  it('keeps manual-activity checks ahead of the budget ceiling', () => {
    const busy = {
      nonAutoAgentActive: true,
      nonAutoAgentEndedAt: null,
      ptyActivity: []
    }
    expect(evaluatePoolAdmission(SOFT_POOL, softSnapshot(), busy, NOW)).toMatchObject({
      status: 'held',
      reason: 'manual_activity'
    })
    expect(evaluatePoolAdmission(SOFT_POOL, softSnapshot(), null, NOW)).toMatchObject({
      status: 'held',
      reason: 'activity_unverified'
    })
  })

  it('holds a soft-budget ceiling whose usage scan is stale or unverified', () => {
    expect(
      evaluatePoolAdmission(SOFT_POOL, softSnapshot({ localBudgetFreshness: 'stale' }), QUIET, NOW)
    ).toMatchObject({ status: 'held', reason: 'window_stale' })
    expect(
      evaluatePoolAdmission(
        SOFT_POOL,
        softSnapshot({ localBudgetFreshness: 'unverified' }),
        QUIET,
        NOW
      )
    ).toMatchObject({ status: 'held', reason: 'quota_unobserved' })
    // A snapshot built without the freshness field cannot prove a fresh scan.
    const legacy = softSnapshot()
    delete legacy.localBudgetFreshness
    expect(evaluatePoolAdmission(SOFT_POOL, legacy, QUIET, NOW)).toMatchObject({
      status: 'held',
      reason: 'quota_unobserved'
    })
  })

  it('defensively holds an admission config with no rule', () => {
    const empty = pool({
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: a legacy config can still carry an empty admission object at runtime; the type now requires one rule.
      admission: {} as unknown as QuotaPoolConfig['admission']
    })
    expect(evaluatePoolAdmission(empty, softSnapshot(), QUIET, NOW)).toMatchObject({
      status: 'held',
      reason: 'admission_unconfigured'
    })
  })
})

describe('manualActivityPolicy allow_parallel (issue #596)', () => {
  const WINDOWS = [
    { windowMinutes: 300, userReservePercent: 30, taskBufferPercent: 15 },
    { windowMinutes: 10080, userReservePercent: 30, taskBufferPercent: 8 }
  ]
  const PARALLEL_POOL = pool({
    admission: { windows: WINDOWS, manualActivityPolicy: 'allow_parallel' }
  })
  const BUSY = { nonAutoAgentActive: true, nonAutoAgentEndedAt: null, ptyActivity: [] }
  const COOLING = {
    nonAutoAgentActive: false,
    nonAutoAgentEndedAt: NOW - 1_000,
    ptyActivity: [{ inputAt: NOW - 2_000, outputAt: NOW - 1_000 }]
  }

  it('admits through manual_activity, manual_cooldown and missing evidence', () => {
    for (const activity of [BUSY, COOLING, null]) {
      expect(evaluatePoolAdmission(PARALLEL_POOL, snapshot(), activity, NOW)).toEqual({
        status: 'admitted'
      })
    }
  })

  it('still enforces the window reserve, freshness and attribution gates', () => {
    expect(
      evaluatePoolAdmission(
        PARALLEL_POOL,
        snapshot({ secondaryWindow: window(90, 10080) }),
        BUSY,
        NOW
      )
    ).toMatchObject({ status: 'held', reason: 'window_insufficient' })
    expect(
      evaluatePoolAdmission(PARALLEL_POOL, snapshot({ isStale: true }), null, NOW)
    ).toMatchObject({ status: 'held', reason: 'window_stale' })
    expect(
      evaluatePoolAdmission(
        PARALLEL_POOL,
        snapshot({ observationIsAttributed: false }),
        BUSY,
        NOW
      )
    ).toMatchObject({ status: 'held', reason: 'quota_unobserved' })
  })

  it('applies to softBudget admission too', () => {
    const softParallel = pool({
      kind: 'credits',
      rateLimitSource: undefined,
      admission: {
        softBudget: { maxUsedPercent: 90, inFlightTaskPercent: 5 },
        manualActivityPolicy: 'allow_parallel'
      },
      softBudget: { window: 'daily', usageProvider: 'pi', maxCostUsd: 5 }
    })
    const softSnapshot = snapshot({
      source: 'local_budget',
      primaryWindow: null,
      secondaryWindow: null,
      localBudgetUsedPercent: 40,
      localBudgetFreshness: 'fresh'
    })
    expect(evaluatePoolAdmission(softParallel, softSnapshot, BUSY, NOW)).toEqual({
      status: 'admitted'
    })
    expect(
      evaluatePoolAdmission(softParallel, softSnapshot, null, NOW)
    ).toEqual({ status: 'admitted' })
    expect(
      evaluatePoolAdmission(
        softParallel,
        { ...softSnapshot, localBudgetUsedPercent: 95 },
        BUSY,
        NOW
      )
    ).toMatchObject({ status: 'held', reason: 'soft_budget_exhausted' })
  })

  it('hold and absent policy keep the manual-activity holds', () => {
    const holdPool = pool({
      admission: { windows: WINDOWS, manualActivityPolicy: 'hold' }
    })
    for (const configured of [holdPool, pool()]) {
      expect(evaluatePoolAdmission(configured, snapshot(), BUSY, NOW)).toMatchObject({
        status: 'held',
        reason: 'manual_activity'
      })
      expect(evaluatePoolAdmission(configured, snapshot(), null, NOW)).toMatchObject({
        status: 'held',
        reason: 'activity_unverified'
      })
    }
  })
})
