import { getAgentSessionOptionCatalog } from '../../../../shared/agent-session-option-catalog'
import {
  agentCustomModelLaunchId,
  getAgentCustomModelConfigSource,
  type AgentCustomModelsRead
} from '../../../../shared/agent-custom-models-config'
import { isTuiAgent } from '../../../../shared/tui-agent-config'
import {
  normalizeDisabledTuiAgents,
  TUI_AGENT_AUTO_PICK_ORDER
} from '../../../../shared/tui-agent-selection'
import { getConnectionId } from '@/lib/connection-context'
import { resolveDefaultAgentForNewTab } from '@/lib/agent-tab-shortcuts'
import {
  discoverRuntimeCommitMessageModels,
  readRuntimeAgentCustomModels
} from '@/runtime/runtime-git-client'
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

/** The executing host's detected-and-enabled agents, in auto-pick order, plus
 *  the agent the launcher resolves without an explicit choice (issue #250).
 *  `resolvedAgent` is always a member of `agents`; it is null only when
 *  `agents` is empty — the same `no-agent` case the launcher reports. */
export function describeTaskWorkbenchDeliverAgents(worktreeId: string): {
  agents: TuiAgent[]
  resolvedAgent: TuiAgent | null
} {
  const state = useAppStore.getState()
  const connectionId = getConnectionId(worktreeId)
  const detected =
    (typeof connectionId === 'string'
      ? state.remoteDetectedAgentIds[connectionId]
      : state.detectedAgentIds) ?? []
  const disabled = new Set(normalizeDisabledTuiAgents(state.settings?.disabledTuiAgents))
  const detectedSet = new Set(detected.filter(isTuiAgent))
  return {
    agents: TUI_AGENT_AUTO_PICK_ORDER.filter(
      (agent) => detectedSet.has(agent) && !disabled.has(agent)
    ),
    resolvedAgent: resolveTaskWorkbenchDeliverAgent(worktreeId)
  }
}

export type TaskWorkbenchDeliverModelField = {
  /** The agent the field's options belong to. */
  agent: TuiAgent
  /** Catalog model ids for that agent, plus the persisted override when it is
   *  not a catalog id (catalogs pass unknown ids through at launch), plus the
   *  executing host's own configured models (issue #250). */
  options: { id: string; label: string }[]
  /** The persisted `deliveryModels[agent]` default, prefilled into the field. */
  defaultModel?: string
}

/**
 * The model row for one agent, or null when that agent's launch cannot take a
 * model: no catalog model flag. The capability check is the catalog's own
 * `modelApply.launchArgs` — the same hook `launchAgentInNewTab` uses — so the
 * form never offers a value the launch would silently drop.
 */
export function describeTaskWorkbenchDeliverModel(
  agent: TuiAgent
): TaskWorkbenchDeliverModelField | null {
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

/** Everything the confirmation's agent row needs for one workspace (issue
 *  #250): the candidate list, the launcher's own resolution as the default,
 *  and each candidate's model field once the executing host's config has been
 *  read. `null` when no agent is detected on the host — the launcher's
 *  `no-agent` case, which needs no picker. */
export type TaskWorkbenchDeliverAgentField = {
  agents: readonly TuiAgent[]
  resolvedAgent: TuiAgent | null
  modelFields: Partial<Record<TuiAgent, TaskWorkbenchDeliverModelField>>
}

function deliverRuntimeGitContext(worktreeId: string) {
  const state = useAppStore.getState()
  const connectionId = getConnectionId(worktreeId)
  return {
    settings: state.settings,
    worktreeId,
    worktreePath: state.getKnownWorktreeById?.(worktreeId)?.path ?? '',
    ...(typeof connectionId === 'string' ? { connectionId } : {})
  }
}

/** The executing host's own configured models for `agent`, already mapped to
 *  launch ids and display names. Only id + name cross the wire — the config's
 *  `apiKey`/`url` never leave the host. Empty for agents without a config
 *  source, an unreadable host, or no entries. */
async function readTaskWorkbenchDeliverHostModels(
  worktreeId: string,
  agent: TuiAgent
): Promise<{ id: string; label: string }[]> {
  if (!getAgentCustomModelConfigSource(agent)) {
    return []
  }
  try {
    const read: AgentCustomModelsRead = await readRuntimeAgentCustomModels(
      deliverRuntimeGitContext(worktreeId),
      agent
    )
    if (!read.ok) {
      return []
    }
    return read.models.map((model) => ({
      id: agentCustomModelLaunchId(agent, model.id),
      label: model.name
    }))
  } catch {
    return []
  }
}

/** The executing host's live model listing for `agent`, for catalogs that
 *  declare `listModels` — Devin's account catalog is the case that started
 *  this (issue #250 follow-up): it has no config file, so the probe is the
 *  only per-host source. Same degradation rule as the config read: a failed
 *  or empty probe leaves the seed and manual input untouched. */
async function discoverTaskWorkbenchDeliverCatalogModels(
  worktreeId: string,
  agent: TuiAgent
): Promise<{ id: string; label: string }[]> {
  if (!getAgentSessionOptionCatalog(agent)?.listModels) {
    return []
  }
  try {
    const result = await discoverRuntimeCommitMessageModels(
      deliverRuntimeGitContext(worktreeId),
      agent
    )
    if (!result.success) {
      return []
    }
    return result.models.map((model) => ({ id: model.id, label: model.label }))
  } catch {
    return []
  }
}

/**
 * The synchronous half of the agent row: candidates, the launcher's own
 * resolution, and each candidate's catalog+persisted model field. Hosts call
 * this at open so the panel mounts with the picker already populated; the
 * executing host's configured models arrive later through
 * {@link enrichTaskWorkbenchDeliverAgentField} (issue #250).
 */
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

/**
 * The asynchronous half: one executing-host read per candidate that declares
 * config models, plus the live catalog probe for agents whose `listModels`
 * says the host owns the list, merged into the field's options. An `exclusive`
 * config source (Devin's pin file) replaces the options outright once it
 * yields rows.
 * A slow or unreachable host degrades to catalog ids + manual input — never
 * to a blocked form (issue #250 acceptance: missing/empty config still allows
 * default and manual entry). The result replaces `field`; callers apply it
 * only while the same confirmation is still open.
 */
export async function enrichTaskWorkbenchDeliverAgentField(
  worktreeId: string,
  field: TaskWorkbenchDeliverAgentField
): Promise<TaskWorkbenchDeliverAgentField> {
  const modelFields = { ...field.modelFields }
  await Promise.all(
    field.agents.map(async (agent) => {
      const base = modelFields[agent]
      if (!base) {
        return
      }
      const source = getAgentCustomModelConfigSource(agent)
      const hostModels = await readTaskWorkbenchDeliverHostModels(worktreeId, agent)
      // An exclusive source (Devin's pin file) IS the candidate list when it
      // yields rows — the seed and the live probe are skipped entirely, so a
      // pinned file never pays for a `models list` spawn it would discard.
      if (source?.exclusive && hostModels.length > 0) {
        const persisted = base.defaultModel
        const options = [...hostModels]
        if (persisted && !options.some((option) => option.id === persisted)) {
          options.push({ id: persisted, label: persisted })
        }
        modelFields[agent] = {
          agent: base.agent,
          options,
          ...(persisted ? { defaultModel: persisted } : {})
        }
        return
      }
      const discoveredModels = await discoverTaskWorkbenchDeliverCatalogModels(
        worktreeId,
        agent
      )
      const known = new Set(base.options.map((option) => option.id))
      const extra = [...hostModels, ...discoveredModels].filter((model) => {
        if (known.has(model.id)) {
          return false
        }
        known.add(model.id)
        return true
      })
      if (extra.length > 0) {
        modelFields[agent] = { ...base, options: [...base.options, ...extra] }
      }
    })
  )
  return { ...field, modelFields }
}
