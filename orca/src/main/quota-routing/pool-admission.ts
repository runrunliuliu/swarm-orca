import type {
  PoolAdmissionHoldReason,
  PoolAdmissionVerdict,
  PoolRuntimeSnapshot,
  QuotaPoolAdmissionWindow,
  QuotaPoolConfig
} from '../../shared/agent-quota-routing-types'

// Auto-evolve AE-05 (design: swarm/docs/design/auto-evolve/development-plan.md §3.1).
// Two serial questions per pool: is manual work touching it, and does every
// necessary window still hold reserve + buffer + in-flight headroom.

/** Grace period for turn startup and hook delivery after driving input. */
export const MANUAL_INPUT_PENDING_MS = 75_000
export const MANUAL_OUTPUT_QUIET_MS = 2 * 60_000
/** Continuous idle time required after the last activity before re-checking. */
export const MANUAL_IDLE_COOLDOWN_MS = 2 * 60_000

export type PtyActivityTimestamps = {
  inputAt: number | null
  outputAt: number | null
}

type PoolActivityFacts = {
  nonAutoAgentActive: boolean
  ptyActivity: readonly PtyActivityTimestamps[]
}

export type PoolActivityState = PoolActivityFacts & {
  nonAutoAgentEndedAt: number | null
}

/** One collect-cycle observation for a pool, supplied by the host's activity
 *  evidence feed. `evidenceAvailable: false` means the host could not prove
 *  either fact — auto requests must treat that as closed, never as quiet. */
export type PoolActivityObservation = PoolActivityFacts & {
  evidenceAvailable: boolean
}

export function initialPoolActivityState(): PoolActivityState {
  return { nonAutoAgentActive: false, nonAutoAgentEndedAt: null, ptyActivity: [] }
}

/** The first quiet hook observation bounds when non-auto activity ended. */
export function advancePoolActivityState(
  state: PoolActivityState,
  observed: PoolActivityFacts,
  now: number
): PoolActivityState {
  const endedAt =
    state.nonAutoAgentActive && !observed.nonAutoAgentActive ? now : state.nonAutoAgentEndedAt
  return {
    nonAutoAgentActive: observed.nonAutoAgentActive,
    nonAutoAgentEndedAt: endedAt,
    // A PTY that disappears from the latest observation stops contributing.
    ptyActivity: observed.ptyActivity
  }
}

/** The two serial manual-activity questions. `held` covers both the active
 *  window and the post-activity cooldown; `until` is when the cooldown ends,
 *  null while still active (it re-arms on any new activity). The cooldown
 *  never lifts a manual pool cooldown — that lives in the snapshot. */
export function evaluateManualActivity(
  state: PoolActivityState,
  now: number
): { held: boolean; reason: 'manual_activity' | 'manual_cooldown' | null; until: number | null } {
  if (state.nonAutoAgentActive) {
    return { held: true, reason: 'manual_activity', until: null }
  }
  let quietAt = state.nonAutoAgentEndedAt
  for (const { inputAt, outputAt } of state.ptyActivity) {
    if (inputAt === null) {
      continue
    }
    const pendingUntil = inputAt + MANUAL_INPUT_PENDING_MS
    const ptyQuietAt =
      outputAt !== null && outputAt > inputAt
        ? Math.max(pendingUntil, outputAt + MANUAL_OUTPUT_QUIET_MS)
        : pendingUntil
    if (now < ptyQuietAt) {
      return { held: true, reason: 'manual_activity', until: null }
    }
    quietAt = quietAt === null ? ptyQuietAt : Math.max(quietAt, ptyQuietAt)
  }
  const eligibleAt = quietAt === null ? null : quietAt + MANUAL_IDLE_COOLDOWN_MS
  if (eligibleAt !== null && now < eligibleAt) {
    return { held: true, reason: 'manual_cooldown', until: eligibleAt }
  }
  return { held: false, reason: null, until: null }
}

function held(reason: PoolAdmissionHoldReason, detail: string): PoolAdmissionVerdict {
  return { status: 'held', reason, detail }
}

/** The observed window whose reported period equals the rule's `windowMinutes`.
 *  Matching by period — across BOTH slots — is what keeps a provider that
 *  swaps primary/secondary from evading a long-window reserve. Exactly one
 *  match is required; zero or ambiguous matches count as missing. */
function matchWindowByPeriod(
  snapshot: PoolRuntimeSnapshot,
  rule: QuotaPoolAdmissionWindow
): { window: NonNullable<PoolRuntimeSnapshot['primaryWindow']> } | { missing: true } {
  const matches = [snapshot.primaryWindow, snapshot.secondaryWindow].filter(
    (window): window is NonNullable<typeof window> =>
      window !== null && window.windowMinutes === rule.windowMinutes
  )
  if (matches.length !== 1) {
    return { missing: true }
  }
  return { window: matches[0] }
}

/** Admission for one pool snapshot. Every configured window must pass;
 *  missing, stale or unattributed quota data holds the whole pool.
 *
 *  In-flight costs are projected per active launch. Ordinary snapshots count
 *  terminals plus reservations conservatively. A constrained auto-evolve
 *  snapshot joins overlapping observations by verified launch identity. */
export function evaluatePoolAdmission(
  pool: QuotaPoolConfig,
  snapshot: PoolRuntimeSnapshot,
  activity: PoolActivityState | null,
  now: number
): PoolAdmissionVerdict {
  const config = pool.admission
  if (!config) {
    return { status: 'admitted' }
  }
  // A config object with neither rule can never prove quota safety.
  if (!config.windows?.length && !config.softBudget) {
    return held('admission_unconfigured', `pool ${pool.poolId} admission has no rule`)
  }
  // A snapshot observes either live-quota windows or a local budget, never
  // both, so a pool carrying both rules is an unsatisfiable configuration
  // (rejected by validation too). Fail closed rather than half-evaluate it.
  if (config.windows?.length && config.softBudget) {
    return held(
      'admission_unconfigured',
      `pool ${pool.poolId} admission mixes window and soft-budget rules`
    )
  }
  // allow_parallel (issue #596) skips only the manual-activity and
  // activity-evidence holds; quota freshness, attribution and the
  // windows/softBudget reserve gates below still apply.
  const parallel = config.manualActivityPolicy === 'allow_parallel'
  if (!parallel) {
    if (activity === null) {
      return held('activity_unverified', `pool ${pool.poolId} has no manual-activity evidence`)
    }
    const manual = evaluateManualActivity(activity, now)
    if (manual.held) {
      return held(
        manual.reason ?? 'manual_activity',
        `pool ${pool.poolId} manual activity hold${manual.until !== null ? ` until ${manual.until}` : ''}`
      )
    }
  }
  if (config.windows && config.windows.length > 0) {
    if (snapshot.source !== 'live_quota' || snapshot.isStale || !(snapshot.observedAt <= now)) {
      return held(
        snapshot.isStale ? 'window_stale' : 'quota_unobserved',
        `pool ${pool.poolId} quota observation is ${snapshot.isStale ? 'stale' : snapshot.source}`
      )
    }
    // Passive-scraped windows carry no PTY-to-agent attribution; auto refill
    // must not spend a human's quota on unattributed numbers.
    if (snapshot.observationIsAttributed === false) {
      return held('quota_unobserved', `pool ${pool.poolId} quota observation is unattributed`)
    }
    for (const rule of config.windows) {
      const matched = matchWindowByPeriod(snapshot, rule)
      if ('missing' in matched) {
        return held(
          'window_missing',
          `pool ${pool.poolId} has no single observed window of ${rule.windowMinutes}min`
        )
      }
      const window = matched.window
      if (
        (window.resetsAt !== null && !(window.resetsAt > now)) ||
        (window.observedAt !== undefined && window.observedAt !== snapshot.observedAt)
      ) {
        return held(
          'window_stale',
          `pool ${pool.poolId} needs a fresh ${rule.windowMinutes}min window`
        )
      }
      if (
        !Number.isFinite(window.usedPercent) ||
        window.usedPercent < 0 ||
        window.usedPercent > 100
      ) {
        return held('quota_unobserved', `pool ${pool.poolId} invalid window consumption`)
      }
      const inFlightPerTask = rule.inFlightTaskPercent ?? rule.taskBufferPercent
      const required =
        rule.userReservePercent + rule.taskBufferPercent + snapshot.activeInFlight * inFlightPerTask
      const remaining = 100 - window.usedPercent
      if (remaining < required) {
        return held(
          'window_insufficient',
          `pool ${pool.poolId} ${rule.windowMinutes}min window remaining ${remaining.toFixed(1)}% ` +
            `< reserve ${rule.userReservePercent}% + buffer ${rule.taskBufferPercent}% ` +
            `+ in-flight ${snapshot.activeInFlight}×${inFlightPerTask}%`
        )
      }
    }
  }
  const soft = config.softBudget
  if (soft) {
    // The ceiling is only as good as the pool budget behind it: a pool whose
    // softBudget was removed, or whose usage cache went stale, cannot admit.
    if (!pool.softBudget) {
      return held(
        'quota_unobserved',
        `pool ${pool.poolId} admission softBudget has no pool softBudget`
      )
    }
    if (snapshot.isStale || !(snapshot.observedAt <= now)) {
      return held(
        snapshot.isStale ? 'window_stale' : 'quota_unobserved',
        `pool ${pool.poolId} soft-budget observation is ${snapshot.isStale ? 'stale' : snapshot.source}`
      )
    }
    const used = snapshot.localBudgetUsedPercent
    // No soft-budget reading — or no configured pool budget behind it —
    // never admits; the ceiling cannot be proven from nothing.
    if (used === null || !Number.isFinite(used) || used < 0) {
      return held('quota_unobserved', `pool ${pool.poolId} has no soft-budget usage reading`)
    }
    // The ceiling is only as good as the usage reading behind it: a usage scan
    // that failed or does not cover today could be holding a stale low value.
    if (snapshot.localBudgetFreshness === 'stale') {
      return held('window_stale', `pool ${pool.poolId} soft-budget usage scan is stale`)
    }
    if (snapshot.localBudgetFreshness !== 'fresh') {
      return held(
        'quota_unobserved',
        `pool ${pool.poolId} soft-budget usage scan freshness is unknown`
      )
    }
    const projected = used + snapshot.activeInFlight * soft.inFlightTaskPercent
    if (projected >= soft.maxUsedPercent) {
      return held(
        'soft_budget_exhausted',
        `pool ${pool.poolId} soft budget projected ${projected.toFixed(1)}% ` +
          `>= ceiling ${soft.maxUsedPercent}% ` +
          `(used ${used.toFixed(1)}% + in-flight ${snapshot.activeInFlight}×${soft.inFlightTaskPercent}%)`
      )
    }
  }
  return { status: 'admitted' }
}
