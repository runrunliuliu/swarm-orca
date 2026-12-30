import {
  agentCustomModelLaunchId,
  CODEBUDDY_CUSTOM_MODEL_LAUNCH_PREFIX,
  getAgentCustomModelConfigSource,
  type AgentCustomModelsRead
} from '../../../../shared/agent-custom-models-config'
import { getAgentSessionOptionCatalog } from '../../../../shared/agent-session-option-catalog'
import { isTuiAgent } from '../../../../shared/tui-agent-config'
import { buildQuotaRoutingModelOptions } from '../../../../shared/quota-routing-launch-model'
import type { QuotaRoutingCandidateEntry } from '../../../../shared/agent-quota-routing-types'
import { getConnectionId } from '@/lib/connection-context'
import {
  discoverRuntimeCommitMessageModels,
  readRuntimeAgentCustomModels
} from '@/runtime/runtime-git-client'
import { readRuntimeAgentQuotaRoutingCandidates } from '@/runtime/runtime-agent-quota-routing-client'
import type { RuntimeGitContext } from '@/runtime/runtime-git-client-context'
import { useAppStore } from '@/store'
import type { TuiAgent } from '../../../../shared/tui-agent'
import {
  describeTaskWorkbenchDeliverModel,
  type TaskWorkbenchDeliverAgentField,
  type TaskWorkbenchDeliverModelField,
  type TaskWorkbenchDeliverModelEmptyReason
} from './task-workbench-deliver-model-field'

/**
 * The asynchronous half of the delivery model row (issues #250, #289): read
 * the executing host once, then project each candidate agent's options from
 * the answer. Kept apart from `task-workbench-deliver-model-field.ts` — the
 * synchronous, store-only description the sidebar can afford on every row —
 * because this module pulls the runtime client graph.
 *
 * Source order (issue #289): a host that answers `loaded` quota-routing
 * candidates is authoritative — only its enabled candidates become options,
 * never the built-in catalog, persisted history, or a CLI probe. `missing` /
 * `unsupported` hosts keep the #250 fallback (the host's own configured
 * models plus its live catalog probe, still no static catalog). `invalid` /
 * `error` hosts fail the row outright with a retry; nothing borrows the
 * desktop's list or an older answer.
 */

function deliverRuntimeGitContext(worktreeId: string): RuntimeGitContext {
  const state = useAppStore.getState()
  const connectionId = getConnectionId(worktreeId)
  return {
    settings: state.settings,
    worktreeId,
    worktreePath: state.getKnownWorktreeById?.(worktreeId)?.path ?? '',
    ...(typeof connectionId === 'string' ? { connectionId } : {})
  }
}

/** The local host's own execution context (issue #697): no worktree selector
 *  and no connection, so quota-routing/custom-model reads answer for this
 *  machine — exactly what the Auto Evolve Center's delivery settings need. */
function deliverHostRuntimeGitContext(): RuntimeGitContext {
  const state = useAppStore.getState()
  return { settings: state.settings, worktreeId: null, worktreePath: '' }
}

function persistedModel(agent: TuiAgent): string | undefined {
  return useAppStore.getState().settings?.deliveryModels?.[agent]?.trim() || undefined
}

/** The persisted default, but only while it is still one of the current
 *  options — a Reload-deleted or re-mapped id is never backfilled (#289). */
function validDefaultModel(
  agent: TuiAgent,
  options: readonly { id: string }[]
): string | undefined {
  const persisted = persistedModel(agent)
  return persisted !== undefined && options.some((option) => option.id === persisted)
    ? persisted
    : undefined
}

/** The executing host's own configured models for `agent`, already mapped to
 *  launch ids and display names (#250). Only id + name cross the wire — the
 *  config's `apiKey`/`url` never leave the host. */
async function readHostModels(
  context: ReturnType<typeof deliverRuntimeGitContext>,
  agent: TuiAgent
): Promise<{ id: string; label: string }[]> {
  if (!getAgentCustomModelConfigSource(agent)) {
    return []
  }
  try {
    const read: AgentCustomModelsRead = await readRuntimeAgentCustomModels(context, agent)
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

/** Raw ids from the executing host's `~/.codebuddy/models.json`, used to
 *  prefix only confirmed local custom models (#289). Undefined when the read
 *  fails — unprefixed candidates then pass through as native ids. */
async function readCodebuddyLocalModelIds(
  context: ReturnType<typeof deliverRuntimeGitContext>
): Promise<ReadonlySet<string> | undefined> {
  try {
    const read: AgentCustomModelsRead = await readRuntimeAgentCustomModels(context, 'codebuddy')
    return read.ok ? new Set(read.models.map((model) => model.id)) : undefined
  } catch {
    return undefined
  }
}

/** The executing host's live model listing for `agent`, for catalogs that
 *  declare `listModels` — Devin's account catalog is the case that started
 *  this (#250). A failed or empty probe leaves the config read untouched. */
async function discoverCatalogModels(
  context: ReturnType<typeof deliverRuntimeGitContext>,
  agent: TuiAgent
): Promise<{ id: string; label: string }[]> {
  if (!getAgentSessionOptionCatalog(agent)?.listModels) {
    return []
  }
  try {
    const result = await discoverRuntimeCommitMessageModels(context, agent)
    if (!result.success) {
      return []
    }
    return result.models.map((model) => ({ id: model.id, label: model.label }))
  } catch {
    return []
  }
}

function quotaEmptyReason(
  agent: string,
  candidates: readonly QuotaRoutingCandidateEntry[]
): TaskWorkbenchDeliverModelEmptyReason {
  const forAgent = candidates.filter((candidate) => candidate.agent === agent)
  if (forAgent.length === 0) {
    return 'no-candidates'
  }
  return forAgent.some((candidate) => candidate.enabled) ? 'unmapped' : 'all-disabled'
}

function quotaModelField(
  agent: TuiAgent,
  candidates: readonly QuotaRoutingCandidateEntry[],
  codebuddyLocalModelIds: ReadonlySet<string> | undefined
): TaskWorkbenchDeliverModelField {
  const built = buildQuotaRoutingModelOptions({ agent, candidates, codebuddyLocalModelIds })
  const options = [...built.options]
  const emptyReason =
    options.length === 0 ? quotaEmptyReason(agent, candidates) : undefined
  const defaultModel = validDefaultModel(agent, options)
  return {
    agent,
    state: 'ready',
    source: 'quota-routing',
    options,
    ...(defaultModel ? { defaultModel } : {}),
    ...(emptyReason ? { emptyReason } : {})
  }
}

/** The #250 fallback: the executing host's configured models plus its live
 *  catalog probe. An `exclusive` config source (Devin's pin file) replaces
 *  the options outright once it yields rows. No static catalog ids. */
async function hostConfigModelField(
  context: ReturnType<typeof deliverRuntimeGitContext>,
  agent: TuiAgent
): Promise<TaskWorkbenchDeliverModelField> {
  const source = getAgentCustomModelConfigSource(agent)
  const hostModels = await readHostModels(context, agent)
  if (source?.exclusive && hostModels.length > 0) {
    const options = [...hostModels]
    const defaultModel = validDefaultModel(agent, options)
    return {
      agent,
      state: 'ready',
      source: 'host-config',
      options,
      ...(defaultModel ? { defaultModel } : {})
    }
  }
  const discovered = await discoverCatalogModels(context, agent)
  const known = new Set(hostModels.map((model) => model.id))
  const options = [...hostModels]
  for (const model of discovered) {
    if (!known.has(model.id)) {
      known.add(model.id)
      options.push(model)
    }
  }
  const defaultModel = validDefaultModel(agent, options)
  return {
    agent,
    state: 'ready',
    source: 'host-config',
    options,
    ...(defaultModel ? { defaultModel } : {}),
    ...(options.length === 0 ? { emptyReason: 'unavailable' as const } : {})
  }
}

/**
 * Resolve every candidate agent's model row against the executing host's
 * quota-routing answer. The result replaces `field`; callers apply it only
 * while the same confirmation is still open (the hook's token drops stale
 * answers). A thrown read is per-host, not per-agent: `invalid` / `error`
 * mark every row `error` so the panel can offer retry.
 */
async function enrichModelFields(
  context: RuntimeGitContext,
  modelFields: Partial<Record<TuiAgent, TaskWorkbenchDeliverModelField>>
): Promise<Partial<Record<TuiAgent, TaskWorkbenchDeliverModelField>>> {
  const result = await readRuntimeAgentQuotaRoutingCandidates(context)
  const resolved = { ...modelFields }
  const agents = Object.keys(resolved)
    .filter(isTuiAgent)
    .filter((agent) => resolved[agent] !== undefined)
  if (result.status === 'loaded') {
    // CodeBuddy prefixes only ids its own models.json confirmed as local;
    // read it once, and only when an enabled unprefixed candidate exists.
    const needsLocalIds =
      agents.includes('codebuddy') &&
      result.candidates.some(
        (candidate) =>
          candidate.agent === 'codebuddy' &&
          candidate.enabled &&
          !(candidate.modelId ?? candidate.profile).trim().startsWith(CODEBUDDY_CUSTOM_MODEL_LAUNCH_PREFIX)
      )
    const codebuddyLocalModelIds = needsLocalIds
      ? await readCodebuddyLocalModelIds(context)
      : undefined
    for (const agent of agents) {
      resolved[agent] = quotaModelField(agent, result.candidates, codebuddyLocalModelIds)
    }
  } else if (result.status === 'missing' || result.status === 'unsupported') {
    await Promise.all(
      agents.map(async (agent) => {
        resolved[agent] = await hostConfigModelField(context, agent)
      })
    )
  } else {
    for (const agent of agents) {
      resolved[agent] = { agent, state: 'error', options: [] }
    }
  }
  return resolved
}

export async function enrichTaskWorkbenchDeliverAgentField(
  worktreeId: string,
  field: TaskWorkbenchDeliverAgentField
): Promise<TaskWorkbenchDeliverAgentField> {
  const modelFields = await enrichModelFields(
    deliverRuntimeGitContext(worktreeId),
    field.modelFields
  )
  return { ...field, modelFields }
}

/** One agent's model row against the local host (issue #697): the Auto Evolve
 *  Center delivery settings ask for a single agent at a time, with no
 *  workspace selector. Returns null when the catalog cannot apply a model —
 *  the same gate `describeTaskWorkbenchDeliverModel` applies. */
export async function readLocalDeliverModelField(
  agent: TuiAgent
): Promise<TaskWorkbenchDeliverModelField | null> {
  const initial = describeTaskWorkbenchDeliverModel(agent)
  if (!initial) {
    return null
  }
  const modelFields = await enrichModelFields(deliverHostRuntimeGitContext(), {
    [agent]: initial
  })
  const field = { ...(modelFields[agent] ?? initial) }
  // `defaultModel` is the manual Deliver last-choice (`settings.deliveryModels`);
  // the auto policy's model is explicit config, so it is never backfilled here —
  // the settings UI shows the manual default in its own section instead.
  delete field.defaultModel
  return field
}

/**
 * Submit-time revalidation (issue #289): an explicit model must still belong
 * to the executing host's current valid set. `loaded` is authoritative — a
 * candidate disabled or a config Reloaded while the panel was open refuses
 * the launch (`false`) so the host can ask for a fresh pick instead of
 * silently launching another model. `missing` / `unsupported` keep the #250
 * compat contract (the fallback list is not re-derived here). `invalid` /
 * `error` cannot prove membership, so they refuse too — "Agent default"
 * (`''`) is always allowed.
 */
export async function validateTaskWorkbenchDeliverModel(
  worktreeId: string,
  agent: TuiAgent,
  model: string
): Promise<boolean> {
  const value = model.trim()
  if (!value) {
    return true
  }
  try {
    return await validateAgainstCurrentCandidates(worktreeId, agent, value)
  } catch {
    // An unreadable host cannot prove membership — refuse rather than launch
    // a model the reader may no longer be allowed to pick.
    return false
  }
}

async function validateAgainstCurrentCandidates(
  worktreeId: string,
  agent: TuiAgent,
  value: string
): Promise<boolean> {
  const context = deliverRuntimeGitContext(worktreeId)
  const result = await readRuntimeAgentQuotaRoutingCandidates(context)
  if (result.status === 'loaded') {
    const needsLocalIds =
      agent === 'codebuddy' &&
      result.candidates.some(
        (candidate) =>
          candidate.agent === 'codebuddy' &&
          candidate.enabled &&
          !(candidate.modelId ?? candidate.profile)
            .trim()
            .startsWith(CODEBUDDY_CUSTOM_MODEL_LAUNCH_PREFIX)
      )
    const codebuddyLocalModelIds = needsLocalIds
      ? await readCodebuddyLocalModelIds(context)
      : undefined
    const built = buildQuotaRoutingModelOptions({
      agent,
      candidates: result.candidates,
      codebuddyLocalModelIds
    })
    return built.options.some((option) => option.id === value)
  }
  return result.status === 'missing' || result.status === 'unsupported'
}
