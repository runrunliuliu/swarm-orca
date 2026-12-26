import type { GlobalSettings } from '../../../../shared/global-settings-types'
import type { TuiAgent } from '../../../../shared/tui-agent'
import { isTuiAgent } from '../../../../shared/tui-agent-config'
import {
  isTuiAgentEnabled,
  pickTuiAgent
} from '../../../../shared/tui-agent-selection'
import type {
  PoolRuntimeSnapshot,
  QuotaRoutingRecommendOptions,
  QuotaRoutingStatus,
  RankedCandidate,
  RoutingDecisionSnapshot
} from '../../../../shared/agent-quota-routing-types'
import { quotaRoutingCandidateLaunchModel } from '../../../../shared/quota-routing-launch-model'
import { createBrowserUuid } from '@/lib/browser-uuid'
import {
  decisionDeadline,
  indexQuotaRecommendations
} from '@/hooks/useQuotaRoutingRecommendation'

export type BotRecommendedTarget = {
  kind: 'recommended'
  tier: 'heavy' | 'standard'
  agent: TuiAgent
  /** Model override for this launch; null means the agent's own default. */
  model: string | null
  launchModel: string
  poolId: string
  candidateId: string
  candidate: RankedCandidate
  pool: PoolRuntimeSnapshot | null
  /** Why `heavy` was not used; null when tier === 'heavy'. */
  degradedReason: string | null
  /** clientMutationId under which the pool slot was reserved pre-launch. */
  reservationId: string
}

export type BotDefaultAgentTarget = {
  kind: 'agent'
  agent: TuiAgent
}

export type BotUnavailableReason = 'no-local-agent' | 'routing-unavailable'

export type BotUnavailableTarget = {
  kind: 'unavailable'
  reason: BotUnavailableReason
  /** Human-readable cause (cooldown remaining, skip reasons); null when unknown. */
  detail: string | null
}

export type BotLaunchTarget =
  | BotRecommendedTarget
  | BotDefaultAgentTarget
  | BotUnavailableTarget

export type BotQuotaRoutingClient = {
  recommend: (options?: QuotaRoutingRecommendOptions) => Promise<RoutingDecisionSnapshot>
  getStatus?: () => Promise<QuotaRoutingStatus>
  reserveLaunch: (poolId: string, clientMutationId?: string) => Promise<void>
  releaseLaunch?: (poolId: string, clientMutationId?: string) => Promise<void>
}

function defaultQuotaRoutingClient(): BotQuotaRoutingClient | null {
  if (typeof window === 'undefined') {
    return null
  }
  const api = window.api?.quotaRouting
  return api ?? null
}

const AVAILABILITY_SKIP_REASONS = new Set([
  'pool_cooldown',
  'pool_concurrency_full',
  'pool_exhausted',
  'soft_budget_exhausted'
])

function isAvailabilityBlocked(candidate: RankedCandidate): boolean {
  return (
    !candidate.eligible &&
    candidate.skipReasons.some((reason) => AVAILABILITY_SKIP_REASONS.has(reason))
  )
}

function resolveDefaultAgent(args: {
  defaultTuiAgent?: GlobalSettings['defaultTuiAgent'] | null
  detectedAgents?: readonly TuiAgent[] | null
  disabledTuiAgents?: Iterable<unknown> | null
}): TuiAgent | null {
  const preferred = args.defaultTuiAgent
  if (preferred && preferred !== 'blank' && isTuiAgent(preferred)) {
    if (
      detectedAllows(preferred, args.detectedAgents) &&
      isTuiAgentEnabled(preferred, args.disabledTuiAgents)
    ) {
      return preferred
    }
  }
  const detected = (args.detectedAgents ?? []).filter(isTuiAgent)
  return pickTuiAgent(null, detected, args.disabledTuiAgents)
}

function detectedAllows(
  agent: string,
  detectedAgents: readonly TuiAgent[] | null | undefined
): agent is TuiAgent {
  if (!isTuiAgent(agent)) {
    return false
  }
  // An empty detection result is ambiguous (probe pending vs nothing installed);
  // only a non-empty list is authoritative enough to veto a recommendation.
  if (detectedAgents && detectedAgents.length > 0 && !detectedAgents.includes(agent)) {
    return false
  }
  return true
}

type BotTier = 'heavy' | 'standard'

type TierAttempt =
  | { ok: true; target: BotRecommendedTarget }
  | { ok: false; reason: string; decision: RoutingDecisionSnapshot | null }

async function attemptTier(args: {
  tier: BotTier
  degradedReason: string | null
  qr: BotQuotaRoutingClient
  detectedAgents: readonly TuiAgent[] | null | undefined
  disabledTuiAgents: Iterable<unknown> | null | undefined
  now: () => number
}): Promise<TierAttempt> {
  const { tier, degradedReason, qr, detectedAgents, disabledTuiAgents, now } = args
  let decision: RoutingDecisionSnapshot
  try {
    decision = await qr.recommend({ taskTier: tier, mode: 'advisory' })
  } catch {
    return { ok: false, reason: `${tier}-recommend-error`, decision: null }
  }
  // Re-check the decision's validity window at launch time; an expired P0/P1
  // rescue must not be launched on.
  if (now() >= decisionDeadline(decision)) {
    return { ok: false, reason: `${tier}-decision-expired`, decision }
  }
  const indexed = indexQuotaRecommendations(decision)
  // Walk the ranked list in order with the selected candidate first: a top
  // pick that is not installed locally or is disabled must not sink the whole
  // tier when a lower-ranked candidate can launch.
  const ordered: RankedCandidate[] = []
  const seenCandidateIds = new Set<string>()
  for (const candidate of [indexed?.topCandidate ?? null, ...decision.rankedCandidates]) {
    if (!candidate || seenCandidateIds.has(candidate.candidateId)) {
      continue
    }
    seenCandidateIds.add(candidate.candidateId)
    ordered.push(candidate)
  }
  if (ordered.length === 0) {
    return { ok: false, reason: `${tier}-no-eligible-candidate`, decision }
  }
  let sawEligible = false
  let reserveFailed = false
  for (const candidate of ordered) {
    if (!candidate.eligible) {
      continue
    }
    sawEligible = true
    if (
      !detectedAllows(candidate.agent, detectedAgents) ||
      !isTuiAgentEnabled(candidate.agent, disabledTuiAgents)
    ) {
      continue
    }
    // The reservation is async; a P0 rescue can expire while an earlier
    // candidate's reservation is in flight, so re-check before each attempt.
    if (now() >= decisionDeadline(decision)) {
      return { ok: false, reason: `${tier}-decision-expired`, decision }
    }
    const agent = candidate.agent
    const launchModel = quotaRoutingCandidateLaunchModel(agent, candidate)
    const trimmed = launchModel.trim()
    const reservationId = `bot_${createBrowserUuid()}`
    try {
      await qr.reserveLaunch(candidate.poolId, reservationId)
    } catch {
      reserveFailed = true
      continue
    }
    return {
      ok: true,
      target: {
        kind: 'recommended',
        tier,
        agent,
        model: trimmed.length > 0 && trimmed !== 'default' ? trimmed : null,
        launchModel,
        poolId: candidate.poolId,
        candidateId: candidate.candidateId,
        candidate,
        pool: decision.poolSnapshots[candidate.poolId] ?? null,
        degradedReason,
        reservationId
      }
    }
  }
  if (!sawEligible) {
    return { ok: false, reason: `${tier}-no-eligible-candidate`, decision }
  }
  return {
    ok: false,
    reason: reserveFailed ? `${tier}-reserve-failed` : `${tier}-agent-unavailable`,
    decision
  }
}

function collectRoutingBlocks(
  decisions: (RoutingDecisionSnapshot | null)[],
  now: () => number
): {
  allUnavailable: boolean
  blockedAgents: Set<string>
  detail: string | null
} {
  const seen = new Set<string>()
  const candidates: RankedCandidate[] = []
  for (const decision of decisions) {
    for (const candidate of decision?.rankedCandidates ?? []) {
      if (!seen.has(candidate.candidateId)) {
        seen.add(candidate.candidateId)
        candidates.push(candidate)
      }
    }
  }
  if (candidates.length === 0) {
    return { allUnavailable: false, blockedAgents: new Set(), detail: null }
  }
  const blocked = candidates.filter(isAvailabilityBlocked)
  const blockedAgents = new Set<string>()
  const poolNotes = new Map<string, string>()
  const nowMs = now()
  // An agent counts as routing-blocked only when every one of its candidates
  // is availability-blocked; a mixed verdict is not proof its pools are down.
  const byAgent = new Map<string, RankedCandidate[]>()
  for (const candidate of candidates) {
    const list = byAgent.get(candidate.agent) ?? []
    list.push(candidate)
    byAgent.set(candidate.agent, list)
  }
  for (const [agent, agentCandidates] of byAgent) {
    if (agentCandidates.every(isAvailabilityBlocked)) {
      blockedAgents.add(agent)
    }
  }
  for (const candidate of blocked) {
    const reasons = candidate.skipReasons.filter((reason) =>
      AVAILABILITY_SKIP_REASONS.has(reason)
    )
    poolNotes.set(
      candidate.poolId,
      reasons.includes('pool_cooldown') ? 'cooldown' : reasons.join('/')
    )
  }
  const allUnavailable = candidates.every(isAvailabilityBlocked)
  let detail: string | null = null
  if (blocked.length > 0) {
    // One note per pool: heavy and standard decisions can repeat the same pool.
    const cooldownRemainingByPool = new Map<string, number>()
    for (const decision of decisions) {
      for (const [poolId, snapshot] of Object.entries(decision?.poolSnapshots ?? {})) {
        if (
          snapshot.cooldownUntil !== null &&
          snapshot.cooldownUntil > nowMs &&
          blocked.some((c) => c.poolId === poolId)
        ) {
          const remainingSec = Math.max(1, Math.ceil((snapshot.cooldownUntil - nowMs) / 1000))
          cooldownRemainingByPool.set(
            poolId,
            Math.max(cooldownRemainingByPool.get(poolId) ?? 0, remainingSec)
          )
        }
      }
    }
    const parts: string[] = []
    for (const [poolId, remainingSec] of cooldownRemainingByPool) {
      parts.push(`${poolId} cooldown ${remainingSec}s`)
    }
    if (parts.length === 0) {
      for (const [poolId, note] of poolNotes) {
        parts.push(`${poolId} ${note}`)
      }
    }
    detail = parts.slice(0, 4).join('; ')
  }
  return { allUnavailable, blockedAgents, detail }
}

export async function resolveBotLaunchTarget(args: {
  defaultTuiAgent?: GlobalSettings['defaultTuiAgent'] | null
  detectedAgents?: readonly TuiAgent[] | null
  disabledTuiAgents?: Iterable<unknown> | null
  quotaRouting?: BotQuotaRoutingClient | null
  now?: () => number
}): Promise<BotLaunchTarget> {
  const now = args.now ?? Date.now
  const qr =
    args.quotaRouting !== undefined ? args.quotaRouting : defaultQuotaRoutingClient()

  const fallbackAgent = (): TuiAgent | null =>
    resolveDefaultAgent({
      defaultTuiAgent: args.defaultTuiAgent,
      detectedAgents: args.detectedAgents,
      disabledTuiAgents: args.disabledTuiAgents
    })
  const unavailable = (
    reason: BotUnavailableReason,
    detail: string | null = null
  ): BotLaunchTarget => ({ kind: 'unavailable', reason, detail })

  if (!qr) {
    const agent = fallbackAgent()
    return agent ? { kind: 'agent', agent } : unavailable('no-local-agent')
  }

  const heavy = await attemptTier({
    tier: 'heavy',
    degradedReason: null,
    qr,
    detectedAgents: args.detectedAgents,
    disabledTuiAgents: args.disabledTuiAgents,
    now
  })
  if (heavy.ok) {
    return heavy.target
  }

  const standard = await attemptTier({
    tier: 'standard',
    degradedReason: heavy.reason,
    qr,
    detectedAgents: args.detectedAgents,
    disabledTuiAgents: args.disabledTuiAgents,
    now
  })
  if (standard.ok) {
    return standard.target
  }

  // Routing produced no launchable candidate. Distinguish "not configured /
  // config error" (defaultAgent fallback is legitimate) from "configured and
  // every pool judged cooldown/full/exhausted" (never silently bypass a pool
  // the router already declared unavailable).
  const status = await qr.getStatus?.().catch(() => null)
  const configured = status
    ? status.configLoaded && status.configError === null && status.candidateCount > 0
    : [heavy.decision, standard.decision].some(
        (decision) => (decision?.rankedCandidates.length ?? 0) > 0
      )
  const agent = fallbackAgent()

  if (!configured) {
    return agent ? { kind: 'agent', agent } : unavailable('no-local-agent')
  }

  const blocks = collectRoutingBlocks([heavy.decision, standard.decision], now)
  if (agent && !blocks.blockedAgents.has(agent)) {
    return { kind: 'agent', agent }
  }
  if (agent) {
    return unavailable('routing-unavailable', blocks.detail)
  }
  return unavailable(
    blocks.allUnavailable ? 'routing-unavailable' : 'no-local-agent',
    blocks.detail
  )
}

/** Releases the pool reservation taken by {@link resolveBotLaunchTarget} when
 *  the launch it was reserved for never started. No-op for non-recommended
 *  targets. */
export function releaseBotLaunchReservation(
  target: BotLaunchTarget,
  client?: Pick<BotQuotaRoutingClient, 'releaseLaunch'> | null
): void {
  if (target.kind !== 'recommended') {
    return
  }
  const qr = client !== undefined ? client : defaultQuotaRoutingClient()
  void qr?.releaseLaunch?.(target.poolId, target.reservationId)?.catch(() => {})
}
