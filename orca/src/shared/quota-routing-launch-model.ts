import {
  agentCustomModelLaunchId,
  CODEBUDDY_CUSTOM_MODEL_LAUNCH_PREFIX
} from './agent-custom-models-config'
import type { QuotaRoutingCandidateEntry } from './agent-quota-routing-types'

/**
 * Launch-model resolution shared by the agent-row recommendation and the
 * delivery model picker (issue #289). `modelId` always wins; a Codex TOML
 * profile name is an alias, never a `-m` value, so it degrades to 'default'.
 * Other agents launch their profile string verbatim — the delivery picker
 * applies stricter per-agent rules through {@link buildQuotaRoutingModelOptions}.
 */
export function quotaRoutingCandidateLaunchModel(
  agent: string,
  candidate: { profile: string; modelId?: string }
): string {
  if (candidate.modelId) {
    return candidate.modelId
  }
  return agent === 'codex' ? 'default' : candidate.profile
}

export type QuotaRoutingModelOption = {
  /** Final value handed to the agent CLI (`--model` equivalent). */
  id: string
  /** Recognizable configured name (the candidate's profile). */
  label: string
}

export type QuotaRoutingModelUnmappedReason =
  /** Enabled candidate that cannot become an explicit launch value. */
  | 'missing-model-id'
  | 'not-launchable'
  /** Resolves to the agent default — launchable only as "no --model". */
  | 'agent-default'

export type QuotaRoutingModelOptions = {
  /** Deduped by final launch id, first config occurrence wins. */
  options: QuotaRoutingModelOption[]
  /** Every configured candidate for this agent, enabled or not. */
  totalCount: number
  /** Enabled candidates for this agent, mapped or not. */
  enabledCount: number
  unmappedCount: number
  unmapped: { candidateId: string; reason: QuotaRoutingModelUnmappedReason }[]
}

const LAUNCH_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

function isAgentDefault(value: string): boolean {
  return value.trim().toLowerCase() === 'default'
}

/** Per-agent launch id, or the reason the candidate cannot map. `modelId`
 *  is the resolved model whenever the config provides one; `profile` is only
 *  trusted where it is known to be a launch value, never a display alias. */
function resolveCandidateLaunchId(
  agent: string,
  candidate: QuotaRoutingCandidateEntry,
  codebuddyLocalModelIds: ReadonlySet<string> | undefined
): { id: string } | { reason: QuotaRoutingModelUnmappedReason } {
  const profile = candidate.profile.trim()
  const modelId = candidate.modelId?.trim()
  switch (agent) {
    case 'codex':
      // A TOML profile name is an alias; without an explicit modelId there is
      // no launchable value — merge into default rather than guess.
      if (!modelId) {
        return { reason: 'missing-model-id' }
      }
      return { id: modelId }
    case 'codebuddy': {
      const value = modelId || profile
      if (!value) {
        return { reason: 'not-launchable' }
      }
      if (value.startsWith(CODEBUDDY_CUSTOM_MODEL_LAUNCH_PREFIX)) {
        return { id: value }
      }
      // Only ids confirmed as local models.json entries get the prefix;
      // native model ids pass through unchanged.
      return {
        id: codebuddyLocalModelIds?.has(value) ? agentCustomModelLaunchId(agent, value) : value
      }
    }
    case 'antigravity':
      if (modelId) {
        return { id: modelId }
      }
      // Display names like "Gemini 3.1 Pro (High)" are not CLI slugs; never guess.
      return LAUNCH_SLUG_RE.test(profile) ? { id: profile } : { reason: 'not-launchable' }
    case 'pi':
    case 'devin':
    default: {
      const value = modelId || profile
      return value ? { id: value } : { reason: 'not-launchable' }
    }
  }
}

/** The per-candidate launch-id resolution behind
 *  {@link buildQuotaRoutingModelOptions}, exposed for callers that need the
 *  mapping for one candidate at a time (e.g. the auto-evolve reviewer
 *  selectors, #345). */
export function quotaRoutingCandidateLaunchId(
  agent: string,
  candidate: QuotaRoutingCandidateEntry,
  codebuddyLocalModelIds?: ReadonlySet<string>
): { id: string } | { reason: QuotaRoutingModelUnmappedReason } {
  return resolveCandidateLaunchId(agent, candidate, codebuddyLocalModelIds)
}

/**
 * The delivery picker's option list for one agent (issue #289): enabled
 * candidates only, config order, deduped by final launch id. Literal `default`
 * never becomes an option — it is the "Agent default" row that passes no
 * model flag. `codebuddyLocalModelIds` is the set of model ids the executing
 * host's `~/.codebuddy/models.json` declared, used to prefix only confirmed
 * local custom models.
 */
export function buildQuotaRoutingModelOptions(args: {
  agent: string
  candidates: readonly QuotaRoutingCandidateEntry[]
  codebuddyLocalModelIds?: ReadonlySet<string>
}): QuotaRoutingModelOptions {
  const { agent, candidates, codebuddyLocalModelIds } = args
  const options: QuotaRoutingModelOption[] = []
  const seen = new Set<string>()
  const unmapped: QuotaRoutingModelOptions['unmapped'] = []
  let totalCount = 0
  let enabledCount = 0

  for (const candidate of candidates) {
    if (candidate.agent !== agent) {
      continue
    }
    totalCount += 1
    if (!candidate.enabled) {
      continue
    }
    enabledCount += 1
    const resolved = resolveCandidateLaunchId(agent, candidate, codebuddyLocalModelIds)
    if ('reason' in resolved) {
      unmapped.push({ candidateId: candidate.candidateId, reason: resolved.reason })
      continue
    }
    const id = resolved.id.trim()
    if (!id) {
      unmapped.push({ candidateId: candidate.candidateId, reason: 'not-launchable' })
      continue
    }
    if (isAgentDefault(id)) {
      unmapped.push({ candidateId: candidate.candidateId, reason: 'agent-default' })
      continue
    }
    if (seen.has(id)) {
      continue
    }
    seen.add(id)
    options.push({ id, label: candidate.profile.trim() || id })
  }

  return { options, totalCount, enabledCount, unmappedCount: unmapped.length, unmapped }
}
