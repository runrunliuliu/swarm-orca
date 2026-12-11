import { getAgentSessionOptionCatalog } from '../../../../shared/agent-session-option-catalog'
import { getConnectionId } from '@/lib/connection-context'
import { resolveDefaultAgentForNewTab } from '@/lib/agent-tab-shortcuts'
import { useAppStore } from '@/store'
import type { TuiAgent } from '../../../../shared/tui-agent'

/**
 * Which agent a Deliver launch will actually start, and the optional model
 * override the confirmation may offer for it (issue #244).
 *
 * Why a separate module from the launcher: the launcher pulls the whole agent
 * startup graph, and the sidebar mounts its delivery hook on every row — the
 * model field must be describable without that graph. The launch path itself
 * re-resolves the agent at submit time; this module answers the same question
 * earlier, for the form, from the same store slices and the same resolver, so
 * the two cannot drift into different agents.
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

export type TaskWorkbenchDeliverModelField = {
  /** The agent the field's options belong to. */
  agent: TuiAgent
  /** Catalog model ids for that agent, plus the persisted override when it is
   *  not a catalog id (catalogs pass unknown ids through at launch). */
  options: { id: string; label: string }[]
  /** The persisted `deliveryModels[agent]` default, prefilled into the field. */
  defaultModel?: string
}

/**
 * The model row the confirmation renders, or null when this launch cannot take
 * a model: no agent at all, or an agent whose session-option catalog has no
 * launch-time model flag. The capability check is the catalog's own
 * `modelApply.launchArgs` — the same hook `launchAgentInNewTab` uses — so the
 * form never offers a value the launch would silently drop.
 */
export function describeTaskWorkbenchDeliverModel(
  worktreeId: string
): TaskWorkbenchDeliverModelField | null {
  const agent = resolveTaskWorkbenchDeliverAgent(worktreeId)
  if (!agent) {
    return null
  }
  const catalog = getAgentSessionOptionCatalog(agent)
  if (!catalog?.modelApply.launchArgs) {
    return null
  }
  const persisted = useAppStore.getState().settings?.deliveryModels?.[agent]?.trim()
  const options = catalog.models.map((model) => ({ id: model.id, label: model.label }))
  if (persisted && !options.some((option) => option.id === persisted)) {
    options.push({ id: persisted, label: persisted })
  }
  return {
    agent,
    options,
    ...(persisted ? { defaultModel: persisted } : {})
  }
}
