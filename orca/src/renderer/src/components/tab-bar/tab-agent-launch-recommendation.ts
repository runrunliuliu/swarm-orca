import { getAgentSessionOptionCatalog } from '../../../../shared/agent-session-option-catalog'
import type { TuiAgent } from '../../../../shared/tui-agent'
import {
  resolveAgentRowRecommendation,
  type AgentRowRecommendation
} from '@/components/agent/agent-row-recommendation'
import { workspaceKindForWorktreeId } from '@/lib/agent-launch-route-input'
import { planAgentSessionLaunch } from '@/lib/agent-session-launch-plan'
import { getRuntimeEnvironmentIdForWorktree } from '@/lib/worktree-runtime-owner'
import { isWebRuntimeSessionActive } from '@/runtime/web-runtime-session'
import { useAppStore } from '@/store'
import {
  decisionDeadline,
  type IndexedQuotaRecommendations
} from '@/hooks/useQuotaRoutingRecommendation'
import type { ActiveOption } from './tab-create-entry-active-option'
import type { TabAgentLaunchOption } from './tab-agent-launch-options'

function topCandidateIs(
  agent: TuiAgent,
  quotaRecommendations: IndexedQuotaRecommendations | null | undefined
): boolean {
  return quotaRecommendations?.topCandidate?.agent === agent
}

/** Whether this launch can carry the recommended model to the agent: a structured session
 *  seeds options from saved settings only, a host-published surface belongs to another
 *  runtime, and an agent without a session-option catalog emits no model flag. */
function canApplyRecommendedAgentModel(agent: TuiAgent, worktreeId: string): boolean {
  const store = useAppStore.getState()
  const runtimeEnvironmentId = getRuntimeEnvironmentIdForWorktree(store, worktreeId)
  if (runtimeEnvironmentId && isWebRuntimeSessionActive(runtimeEnvironmentId)) {
    return false
  }
  const route = planAgentSessionLaunch(store, {
    agent,
    workspace: { kind: workspaceKindForWorktreeId(worktreeId), worktreeId }
  }).route
  if (route === 'structured-native-chat') {
    return false
  }
  return getAgentSessionOptionCatalog(agent)?.modelApply.launchArgs !== undefined
}

export function resolveTabAgentRowRecommendation(
  agent: TuiAgent,
  quotaRecommendations: IndexedQuotaRecommendations | null | undefined,
  worktreeId: string
): AgentRowRecommendation | null {
  if (!topCandidateIs(agent, quotaRecommendations)) {
    return null
  }
  return resolveAgentRowRecommendation(agent, quotaRecommendations ?? null, {
    canApplyModel: canApplyRecommendedAgentModel(agent, worktreeId)
  })
}

export type TabAgentLaunchResolution = {
  /** The displayed recommendation re-checked against the wall clock at submit time. */
  recommendation: AgentRowRecommendation | null
  /** Model for `launchAgentInNewTab`; null launches on the configured defaults. */
  model: string | null
}

export function resolveTabAgentLaunch(
  agent: TuiAgent,
  quotaRecommendations: IndexedQuotaRecommendations | null | undefined,
  worktreeId: string
): TabAgentLaunchResolution {
  const recommendation = resolveTabAgentRowRecommendation(agent, quotaRecommendations, worktreeId)
  // Same liveness rule as the hook: the earliest P0 validUntil across the whole decision,
  // not just the displayed candidate's own window.
  const live = Date.now() < decisionDeadline(quotaRecommendations?.decision ?? null)
  return {
    recommendation: live ? recommendation : null,
    model: live ? (recommendation?.appliedModel ?? null) : null
  }
}

export function submitTabAgentLaunch(args: {
  agent: TuiAgent
  quotaRecommendations: IndexedQuotaRecommendations | null | undefined
  worktreeId: string
  structuredLaunchPending: boolean
  onLaunchAgent?: (agent: TuiAgent, model?: string) => void
  onDidOpenEntry?: () => void
}): void {
  if (args.structuredLaunchPending) {
    return
  }
  const launch = resolveTabAgentLaunch(args.agent, args.quotaRecommendations, args.worktreeId)
  reserveTabAgentRecommendationPool(launch.recommendation)
  if (launch.model) {
    args.onLaunchAgent?.(args.agent, launch.model)
  } else {
    args.onLaunchAgent?.(args.agent)
  }
  args.onDidOpenEntry?.()
}

export function reserveTabAgentRecommendationPool(
  recommendation: AgentRowRecommendation | null
): void {
  if (!recommendation) {
    return
  }
  void window.api?.quotaRouting?.reserveLaunch(recommendation.poolId)?.catch(() => {})
}

export function toTabAgentActiveOption(
  option: TabAgentLaunchOption,
  quotaRecommendations: IndexedQuotaRecommendations | null | undefined,
  worktreeId: string
): ActiveOption {
  const indexed = quotaRecommendations ?? null
  return {
    kind: 'agent',
    option,
    recommendation: resolveTabAgentRowRecommendation(option.agent, indexed, worktreeId),
    quotaHint: indexed?.byAgent.get(option.agent) ?? null
  }
}
