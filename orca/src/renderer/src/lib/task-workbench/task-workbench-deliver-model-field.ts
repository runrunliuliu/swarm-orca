import { getAgentSessionOptionCatalog } from '../../../../shared/agent-session-option-catalog'
import { isTuiAgent } from '../../../../shared/tui-agent-config'
import {
  normalizeDisabledTuiAgents,
  TUI_AGENT_AUTO_PICK_ORDER
} from '../../../../shared/tui-agent-selection'
import { getConnectionId } from '@/lib/connection-context'
import { resolveDefaultAgentForNewTab } from '@/lib/agent-tab-shortcuts'
import { useAppStore } from '@/store'
import type { TuiAgent } from '../../../../shared/tui-agent'

/**
 * Which agent a Deliver launch will actually start, and the synchronous half
 * of the per-agent model row the confirmation offers (issues #244, #250,
 * #289).
 *
 * Why a separate module from the launcher: the launcher pulls the whole agent
 * startup graph, and the sidebar mounts its delivery hook on every row — the
 * model field must be describable without that graph. The launch path itself
 * re-resolves the agent at submit time; this module answers the same question
 * earlier, for the form, from the same store slices and the same resolver, so
 * the two cannot drift into different agents.
 *
 * The asynchronous half — the executing host's quota-routing candidates or,
 * on hosts without them, its configured/discovered models — lives in
 * `task-workbench-deliver-model-read.ts` so this file stays the cheap,
 * store-only description both delivery hosts can import on every row.
 */

/** The agent `launchTaskWorkbenchDeliver` will pick for this workspace, or
 *  null when there is none (the launcher's `no-agent` case). */
export function resolveTaskWorkbenchDeliverAgent(worktreeId: string): TuiAgent | null {
  const state = useAppStore.getState()
  // Why the connection id: a remote workspace's agents are the remote host's.
  const connectionId = getConnectionId(worktreeId)
  return resolveDefaultAgentForNewTab({
    defaultTuiAgent: state.settings?.defaultTuiAgent,
    detectedAgentIds:
      typeof connectionId === 'string'
        ? state.remoteDetectedAgentIds[connectionId]
        : state.detectedAgentIds,
    disabledTuiAgents: state.settings?.disabledTuiAgents
  })
}

/** The detected-and-enabled agents for one execution host plus the agent the
 *  launcher resolves without an explicit choice, in auto-pick order.
 *  `resolvedAgent` is always a member of `agents`; it is null only when
 *  `agents` is empty — the same `no-agent` case the launcher reports. */
export function describeDeliverAgentsForHost(args: {
  detectedAgentIds: readonly TuiAgent[] | null | undefined
  disabledTuiAgents: readonly TuiAgent[] | null | undefined
  defaultTuiAgent: TuiAgent | 'blank' | null | undefined
}): {
  agents: TuiAgent[]
  resolvedAgent: TuiAgent | null
} {
  const detected = args.detectedAgentIds ?? []
  const disabled = new Set(normalizeDisabledTuiAgents(args.disabledTuiAgents))
  const detectedSet = new Set(detected.filter(isTuiAgent))
  return {
    agents: TUI_AGENT_AUTO_PICK_ORDER.filter(
      (agent) => detectedSet.has(agent) && !disabled.has(agent)
    ),
    resolvedAgent: resolveDefaultAgentForNewTab({
      defaultTuiAgent: args.defaultTuiAgent,
      detectedAgentIds: detected,
      disabledTuiAgents: args.disabledTuiAgents
    })
  }
}

/** The executing host's detected-and-enabled agents (issue #250). */
export function describeTaskWorkbenchDeliverAgents(worktreeId: string): {
  agents: TuiAgent[]
  resolvedAgent: TuiAgent | null
} {
  const state = useAppStore.getState()
  // Why the connection id: a remote workspace's agents are the remote host's.
  const connectionId = getConnectionId(worktreeId)
  return describeDeliverAgentsForHost({
    detectedAgentIds:
      typeof connectionId === 'string'
        ? state.remoteDetectedAgentIds[connectionId]
        : state.detectedAgentIds,
    disabledTuiAgents: state.settings?.disabledTuiAgents,
    defaultTuiAgent: state.settings?.defaultTuiAgent
  })
}

/** The local host's detected-and-enabled agents — the Auto Evolve Center's
 *  delivery settings edit the same picker a local Deliver launch would use
 *  (issue #697), without a workspace selector. */
export function describeLocalDeliverAgents(): {
  agents: TuiAgent[]
  resolvedAgent: TuiAgent | null
} {
  const state = useAppStore.getState()
  return describeDeliverAgentsForHost({
    detectedAgentIds: state.detectedAgentIds,
    disabledTuiAgents: state.settings?.disabledTuiAgents,
    defaultTuiAgent: state.settings?.defaultTuiAgent
  })
}

/** Where a ready model row's options came from (issue #289): the executing
 *  host's quota-routing candidates, or — on hosts without that config — its
 *  own configured models and live catalog probe (#250). Never the built-in
 *  catalog: the picker only offers what the executing host can launch. */
export type TaskWorkbenchDeliverModelSource = 'quota-routing' | 'host-config'

/** Why a ready row offers no model option besides "Agent default". */
export type TaskWorkbenchDeliverModelEmptyReason =
  /** The host's quota config has no candidate for this agent at all. */
  | 'no-candidates'
  /** Candidates exist but every one is disabled. */
  | 'all-disabled'
  /** Enabled candidates exist but none maps to a launchable model id. */
  | 'unmapped'
  /** The #250 fallback path found no configured or discovered models. */
  | 'unavailable'

export type TaskWorkbenchDeliverModelField = {
  /** The agent the field's options belong to. */
  agent: TuiAgent
  /** `loading` until the executing host's read lands; `error` when the read
   *  failed or the config is invalid — the row then offers only "Agent
   *  default" plus a retry. */
  state: 'loading' | 'ready' | 'error'
  /** Launch ids the agent CLI accepts, deduped, config order. Empty while
   *  loading or on error. */
  options: { id: string; label: string }[]
  /** The persisted `deliveryModels[agent]` default — set only when it is a
   *  member of the current `options`, so a Reload-deleted or re-mapped value
   *  is never backfilled (issue #289). */
  defaultModel?: string
  /** Present once `state` is `ready`. */
  source?: TaskWorkbenchDeliverModelSource
  /** Present when `ready` and `options` is empty. */
  emptyReason?: TaskWorkbenchDeliverModelEmptyReason
}

/**
 * The synchronous half of one agent's model row: present only when the
 * agent's catalog applies a launch-time model flag (`modelApply.launchArgs`,
 * the same hook `launchAgentInNewTab` uses), so the form never offers a value
 * the launch would silently drop. Options stay empty and `state` stays
 * `loading` until `enrichTaskWorkbenchDeliverAgentField` resolves — no static
 * catalog ids or unverified persisted values are shown first (issue #289).
 */
export function describeTaskWorkbenchDeliverModel(
  agent: TuiAgent
): TaskWorkbenchDeliverModelField | null {
  if (!getAgentSessionOptionCatalog(agent)?.modelApply.launchArgs) {
    return null
  }
  return { agent, state: 'loading', options: [] }
}

/** Everything the confirmation's agent row needs for one workspace (issues
 *  #250, #289): the candidate list, the launcher's own resolution as the
 *  default, and each candidate's model row in its initial `loading` state.
 *  `null` when no agent is detected on the host — the launcher's `no-agent`
 *  case, which needs no picker. */
export type TaskWorkbenchDeliverAgentField = {
  agents: readonly TuiAgent[]
  resolvedAgent: TuiAgent | null
  modelFields: Partial<Record<TuiAgent, TaskWorkbenchDeliverModelField>>
}

export function describeTaskWorkbenchDeliverAgentField(
  worktreeId: string
): TaskWorkbenchDeliverAgentField | null {
  const { agents, resolvedAgent } = describeTaskWorkbenchDeliverAgents(worktreeId)
  if (agents.length === 0) {
    return null
  }
  const modelFields: Partial<Record<TuiAgent, TaskWorkbenchDeliverModelField>> = {}
  for (const agent of agents) {
    const field = describeTaskWorkbenchDeliverModel(agent)
    if (field) {
      modelFields[agent] = field
    }
  }
  return { agents, resolvedAgent, modelFields }
}
