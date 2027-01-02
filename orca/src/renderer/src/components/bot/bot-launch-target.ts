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
import {
  attemptTier,
  collectRoutingBlocks,
  defaultQuotaRoutingClient,
  detectedAllows
} from './bot-launch-tier-walk'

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

export type BotUnavailableReason = 'no-local-agent' | 'routing-unavailable' | 'remote-error'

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

function describeHeavyTierFailure(reason: string): string {
  switch (reason) {
    case 'heavy-recommend-error':
      return 'heavy recommendation failed'
    case 'heavy-decision-expired':
      return 'heavy recommendation expired'
    case 'heavy-no-eligible-candidate':
      return 'no eligible heavy candidate'
    case 'heavy-agent-unavailable':
      return 'no launchable heavy agent on this host'
    case 'heavy-reserve-failed':
      return 'heavy pool reservation failed'
    default:
      return reason
  }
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

  if (heavy.reason === 'heavy-recommend-error') {
    const agent = fallbackAgent()
    return agent ? { kind: 'agent', agent } : unavailable('no-local-agent')
  }

  // Routing produced no launchable heavy candidate. Distinguish "not configured /
  // config error" (defaultAgent fallback is legitimate) from "configured and
  // every heavy candidate judged unavailable" (never silently downgrade or
  // bypass the router's verdict).
  const status = await qr.getStatus?.().catch(() => null)
  const configured = status
    ? status.configLoaded && status.configError === null && status.candidateCount > 0
    : (heavy.decision?.rankedCandidates.length ?? 0) > 0

  if (!configured) {
    const agent = fallbackAgent()
    return agent ? { kind: 'agent', agent } : unavailable('no-local-agent')
  }

  const blocks = collectRoutingBlocks([heavy.decision], now)
  const detail = blocks.detail ?? describeHeavyTierFailure(heavy.reason)
  if (!fallbackAgent()) {
    return unavailable(
      blocks.allUnavailable ? 'routing-unavailable' : 'no-local-agent',
      detail
    )
  }
  return unavailable('routing-unavailable', detail)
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

export { resolveBotAgentLaunchTarget } from './bot-launch-tier-walk'
