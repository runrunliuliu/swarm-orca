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

/** Manual-input recency that marks a pool human-active (pilot suggestion). */
export const MANUAL_INPUT_WINDOW_MS = 10 * 60_000
/** Continuous idle time required after the last activity before re-checking. */
export const MANUAL_IDLE_COOLDOWN_MS = 2 * 60_000

export type PoolActivityState = {
  nonAutoAgentActive: boolean
  nonAutoAgentEndedAt: number | null
  lastManualInputAt: number | null
}

/** One collect-cycle observation for a pool, supplied by the host's activity
 *  evidence feed. `evidenceAvailable: false` means the host could not prove
 *  either fact — auto requests must treat that as closed, never as quiet. */
export type PoolActivityObservation = {
  evidenceAvailable: boolean
  nonAutoAgentActive: boolean
  lastManualInputAt: number | null
}

export function initialPoolActivityState(): PoolActivityState {
  return { nonAutoAgentActive: false, nonAutoAgentEndedAt: null, lastManualInputAt: null }
}

/** Fold one observation into the tracked state. A non-auto agent that was
 *  active and now is not stamps the end time at this observation — the closest
 *  provable bound, since absence of a row is the only exit evidence. */
export function advancePoolActivityState(
  state: PoolActivityState,
  observed: { nonAutoAgentActive: boolean; lastManualInputAt: number | null },
  now: number
): PoolActivityState {
  const endedAt =
    state.nonAutoAgentActive && !observed.nonAutoAgentActive ? now : state.nonAutoAgentEndedAt
  return {
    nonAutoAgentActive: observed.nonAutoAgentActive,
    nonAutoAgentEndedAt: endedAt,
    lastManualInputAt:
      observed.lastManualInputAt === null
        ? state.lastManualInputAt
        : Math.max(state.lastManualInputAt ?? 0, observed.lastManualInputAt)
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
  const inputQuietAt =
    state.lastManualInputAt !== null ? state.lastManualInputAt + MANUAL_INPUT_WINDOW_MS : null
  if ((inputQuietAt !== null && now < inputQuietAt) || state.nonAutoAgentActive) {
    return { held: true, reason: 'manual_activity', until: null }
  }
  // Exit the active state only after BOTH serial conditions hold: no input
  // inside the window AND no non-auto agent active. The idle cooldown then
  // runs from the later of the two quiet points.
  const quietPoints: number[] = []
  if (inputQuietAt !== null) {
    quietPoints.push(inputQuietAt)
  }
  if (state.nonAutoAgentEndedAt !== null) {
    quietPoints.push(state.nonAutoAgentEndedAt)
  }
  if (quietPoints.length === 0) {
    return { held: false, reason: null, until: null }
  }
  const eligibleAt = Math.max(...quietPoints) + MANUAL_IDLE_COOLDOWN_MS
  if (now < eligibleAt) {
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
 *  `activeInFlight` counts live agent terminals PLUS short-lived launch
 *  reservations — an upper bound on in-flight tasks, not a deduplicated
 *  measurement of unreflected consumption (a reservation and its terminal
 *  overlap for up to the reservation TTL). The per-task percent is therefore
 *  an estimate applied to a conservative count; it is deliberately not
 *  presented as exact consumption. */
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
  return { status: 'admitted' }
}
