import type { TuiAgent } from '../../../../shared/tui-agent'
import { isTuiAgent } from '../../../../shared/tui-agent-config'
import { isTuiAgentEnabled } from '../../../../shared/tui-agent-selection'
import type {
  RankedCandidate,
  RoutingDecisionSnapshot
} from '../../../../shared/agent-quota-routing-types'
import { quotaRoutingCandidateLaunchModel } from '../../../../shared/quota-routing-launch-model'
import { createBrowserUuid } from '@/lib/browser-uuid'
import {
  decisionDeadline,
  indexQuotaRecommendations,
  type IndexedQuotaRecommendations
} from '@/hooks/useQuotaRoutingRecommendation'
import type {
  BotLaunchTarget,
  BotQuotaRoutingClient,
  BotRecommendedTarget
} from './bot-launch-target'

export function defaultQuotaRoutingClient(): BotQuotaRoutingClient | null {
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

export function detectedAllows(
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

export type TierAttempt =
  | { ok: true; target: BotRecommendedTarget }
  | { ok: false; reason: string; decision: RoutingDecisionSnapshot | null }

export async function attemptTier(args: {
  tier: BotTier
  degradedReason: string | null
  qr: BotQuotaRoutingClient
  detectedAgents: readonly TuiAgent[] | null | undefined
  disabledTuiAgents: Iterable<unknown> | null | undefined
  /** Restrict the walk to one agent's candidates (explicit menu pick). */
  agent?: TuiAgent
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
  const scoped = args.agent ? ordered.filter((c) => c.agent === args.agent) : ordered
  if (scoped.length === 0) {
    return { ok: false, reason: `${tier}-no-eligible-candidate`, decision }
  }
  let sawEligible = false
  let reserveFailed = false
  for (const candidate of scoped) {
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

export function collectRoutingBlocks(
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
    const reasons = candidate.skipReasons.filter((reason) => AVAILABILITY_SKIP_REASONS.has(reason))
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

/** True when a decision still has a candidate this host could launch: eligible,
 *  detected and not disabled. Mirrors the walk inside {@link attemptTier}. */
export function hasLaunchableBotCandidate(
  indexed: IndexedQuotaRecommendations | null | undefined,
  args: {
    detectedAgents?: readonly TuiAgent[] | null
    disabledTuiAgents?: Iterable<unknown> | null
  }
): boolean {
  return (indexed?.decision.rankedCandidates ?? []).some(
    (candidate) =>
      candidate.eligible &&
      detectedAllows(candidate.agent, args.detectedAgents) &&
      isTuiAgentEnabled(candidate.agent, args.disabledTuiAgents)
  )
}

/** Menu display pick: heavy while it can still launch something here, else the
 *  standard decision, else whichever snapshot exists for cooldown annotations. */
export function selectBotMenuQuotaRecommendations(args: {
  heavy: IndexedQuotaRecommendations | null
  standard: IndexedQuotaRecommendations | null
  detectedAgents?: readonly TuiAgent[] | null
  disabledTuiAgents?: Iterable<unknown> | null
}): IndexedQuotaRecommendations | null {
  const launchable = {
    detectedAgents: args.detectedAgents,
    disabledTuiAgents: args.disabledTuiAgents
  }
  if (hasLaunchableBotCandidate(args.heavy, launchable)) {
    return args.heavy
  }
  if (hasLaunchableBotCandidate(args.standard, launchable)) {
    return args.standard
  }
  return args.heavy ?? args.standard
}

/**
 * Launch target for an agent the user picked explicitly in the BOT new-tab
 * menu. A matching ranked candidate still wins (recommended model + pool
 * reservation); anything else launches on the agent's own defaults — a manual
 * pick is never vetoed by pool cooldown the way the default-agent path is.
 */
export async function resolveBotAgentLaunchTarget(args: {
  agent: TuiAgent
  detectedAgents?: readonly TuiAgent[] | null
  disabledTuiAgents?: Iterable<unknown> | null
  quotaRouting?: BotQuotaRoutingClient | null
  now?: () => number
}): Promise<BotLaunchTarget> {
  const now = args.now ?? Date.now
  const agent = args.agent
  if (
    !detectedAllows(agent, args.detectedAgents) ||
    !isTuiAgentEnabled(agent, args.disabledTuiAgents)
  ) {
    return { kind: 'unavailable', reason: 'no-local-agent', detail: null }
  }
  const qr = args.quotaRouting !== undefined ? args.quotaRouting : defaultQuotaRoutingClient()
  if (!qr) {
    return { kind: 'agent', agent }
  }
  const shared = {
    qr,
    detectedAgents: args.detectedAgents,
    disabledTuiAgents: args.disabledTuiAgents,
    agent,
    now
  }
  const heavy = await attemptTier({ tier: 'heavy', degradedReason: null, ...shared })
  if (heavy.ok) {
    return heavy.target
  }
  const standard = await attemptTier({
    tier: 'standard',
    degradedReason: heavy.reason,
    ...shared
  })
  if (standard.ok) {
    return standard.target
  }
  return { kind: 'agent', agent }
}
