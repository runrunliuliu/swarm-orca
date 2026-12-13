import { describe, expect, it } from 'vitest'
import type { PoolRuntimeSnapshot, QuotaPoolConfig } from '../../shared/agent-quota-routing-types'
import {
  advancePoolActivityState,
  evaluateManualActivity,
  evaluatePoolAdmission,
  initialPoolActivityState,
  MANUAL_IDLE_COOLDOWN_MS,
  MANUAL_INPUT_WINDOW_MS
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
  it('holds during the input window, then cools down from the later quiet point', () => {
    const lastInput = NOW - 5 * 60_000 // inside the 10min window
    let state = advancePoolActivityState(
      initialPoolActivityState(),
      { nonAutoAgentActive: false, lastManualInputAt: lastInput },
      NOW
    )
    expect(evaluateManualActivity(state, NOW)).toMatchObject({
      held: true,
      reason: 'manual_activity'
    })
    // Input window ends at lastInput+10m; cooldown eligible 2m after that.
    const eligibleAt = lastInput + MANUAL_INPUT_WINDOW_MS + MANUAL_IDLE_COOLDOWN_MS
    state = advancePoolActivityState(
      state,
      { nonAutoAgentActive: false, lastManualInputAt: lastInput },
      eligibleAt - 1
    )
    expect(evaluateManualActivity(state, eligibleAt - 1).held).toBe(true)
    expect(evaluateManualActivity(state, eligibleAt)).toMatchObject({ held: false })
    const interrupted = advancePoolActivityState(
      state,
      { nonAutoAgentActive: false, lastManualInputAt: eligibleAt - 1 },
      eligibleAt
    )
    expect(evaluateManualActivity(interrupted, eligibleAt).held).toBe(true)
    expect(evaluateManualActivity(interrupted, eligibleAt - 1 + 12 * 60_000).held).toBe(false)
  })

  it('recomputes cooldown from max(last input + window, non-auto agent end) + 2min', () => {
    // Agent ended recently; input is older. Cooldown must wait for the agent end.
    const agentEnd = NOW - 60_000
    const state = {
      nonAutoAgentActive: false,
      nonAutoAgentEndedAt: agentEnd,
      lastManualInputAt: NOW - 30 * 60_000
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
      lastManualInputAt: NOW - 60 * 60_000
    }
    expect(evaluateManualActivity(state, NOW)).toMatchObject({
      held: true,
      reason: 'manual_activity'
    })
  })

  it('stamps the agent end at the first observation where it is gone', () => {
    const active = advancePoolActivityState(
      initialPoolActivityState(),
      { nonAutoAgentActive: true, lastManualInputAt: null },
      NOW - 1000
    )
    expect(active.nonAutoAgentActive).toBe(true)
    const gone = advancePoolActivityState(
      active,
      { nonAutoAgentActive: false, lastManualInputAt: null },
      NOW
    )
    expect(gone.nonAutoAgentEndedAt).toBe(NOW)
  })
})
