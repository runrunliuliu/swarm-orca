/**
 * Shared model-identity resolution (issue #290).
 *
 * Usage statistics observe what a session log actually recorded (`rawModel`,
 * `provider`, `reasoningEffort`); quota routing knows candidates, model ids and
 * pools from configuration. This module is the one place both sides agree on
 * how an observed model maps onto a candidate — conservatively:
 *
 * - scope to the agent first, then match the recorded model id exactly;
 * - a `provider/model` profile (the pi convention) makes the provider a
 *   *constraint* on the candidate, not a second alias: an observation from a
 *   different provider never matches, and a missing provider never narrows the
 *   field to one candidate;
 * - other agents' ids are matched literally — a `/` inside their model id is
 *   part of the id, not a provider split;
 * - aliases apply only through verified mappings passed in as input, every
 *   conflicting alias is collected (never "first wins"), and an exact recorded
 *   id beats an alias;
 * - on multiple matches only fields every match agrees on are filled
 *   (`poolId` can survive a candidate ambiguity, `candidateId` cannot);
 * - no match, missing data and conflicts stay distinguishable via `match`.
 */
import type { AgentCandidateConfig } from './agent-quota-routing-types'
import { CODEBUDDY_CUSTOM_MODEL_LAUNCH_PREFIX } from './agent-custom-models-config'

export type ModelIdentityMatchKind = 'exact' | 'alias' | 'ambiguous' | 'none'

/** A verified observed-name → canonical model id mapping (e.g. a launch-profile alias). */
export type ModelAliasMapping = {
  alias: string
  modelId: string
  /** When set, the alias only applies to observations from this provider. */
  provider?: string | null
}

export type ModelIdentityInput = {
  agent: string
  /** The model name exactly as the usage source recorded it. */
  rawModel: string | null
  /** Provider the usage source recorded, when it records one. */
  provider?: string | null
  /** Reasoning/thinking effort the usage source recorded, when it records one. */
  reasoningEffort?: string | null
  candidates?: readonly AgentCandidateConfig[]
  aliases?: readonly ModelAliasMapping[]
}

export type ModelIdentity = {
  rawModel: string | null
  provider: string | null
  /** Canonical model id: the alias target when an alias applied, else `rawModel`. */
  modelId: string | null
  reasoningEffort: string | null
  /** Set only when exactly one candidate matched. */
  candidateId: string | null
  profile: string | null
  /** Set when every matching candidate agrees on the pool. */
  poolId: string | null
  match: ModelIdentityMatchKind
}

/** Agents whose launch profile is `provider/model`; only they get the split. */
const PROVIDER_SLASH_PROFILE_AGENTS: ReadonlySet<string> = new Set(['pi'])

function splitProviderModel(value: string): { provider: string; model: string } | null {
  const slash = value.indexOf('/')
  if (slash <= 0 || slash === value.length - 1) {
    return null
  }
  return { provider: value.slice(0, slash), model: value.slice(slash + 1) }
}

/** The literal model ids a candidate answers to, plus its provider constraints. */
function candidateModelSurface(
  candidate: AgentCandidateConfig,
  agent: string
): { models: string[]; providerConstraints: string[] } {
  const splitAware = PROVIDER_SLASH_PROFILE_AGENTS.has(agent)
  // For Codex `modelId` is the explicit actual model id while `profile` names
  // a TOML launch profile — when both exist the profile is not a model id and
  // must not match usage rows. Pi is the exception: its `provider/model`
  // profile *is* the model surface; other agents keep profile as a fallback.
  const values =
    agent === 'codex' && candidate.modelId
      ? [candidate.modelId]
      : [candidate.modelId, candidate.profile]
  const models: string[] = []
  const providerConstraints: string[] = []
  for (const value of values) {
    if (!value) {
      continue
    }
    const split = splitAware ? splitProviderModel(value) : null
    if (split) {
      models.push(split.model)
      providerConstraints.push(split.provider)
    } else {
      models.push(value)
      // CodeBuddy custom models launch as `custom-local:<id>` while usage logs
      // record the bare id: the stripped form is an extra surface so a custom
      // `x` and a built-in `x` collide into an honest ambiguity instead of the
      // built-in silently winning.
      if (
        agent === 'codebuddy' &&
        value.startsWith(CODEBUDDY_CUSTOM_MODEL_LAUNCH_PREFIX)
      ) {
        models.push(value.slice(CODEBUDDY_CUSTOM_MODEL_LAUNCH_PREFIX.length))
      }
    }
  }
  return { models, providerConstraints }
}

function candidateMatches(
  candidate: AgentCandidateConfig,
  agent: string,
  model: string,
  provider: string | null
): boolean {
  const surface = candidateModelSurface(candidate, agent)
  if (!surface.models.includes(model)) {
    return false
  }
  // A provider constraint only narrows when the observation actually names a
  // provider: an unrecorded provider must not eliminate candidates and hand the
  // usage to whichever pool survives.
  if (surface.providerConstraints.length === 0 || provider === null) {
    return true
  }
  return surface.providerConstraints.includes(provider)
}

function matchCandidates(
  candidates: readonly AgentCandidateConfig[],
  agent: string,
  model: string,
  provider: string | null
): AgentCandidateConfig[] {
  return candidates.filter((candidate) =>
    candidateMatches(candidate, agent, model, provider)
  )
}

/** Every distinct canonical id the verified aliases agree on; >1 means conflict. */
function resolveAliasModelIds(
  input: ModelIdentityInput,
  provider: string | null
): string[] {
  if (!input.rawModel) {
    return []
  }
  const ids = new Set<string>()
  for (const alias of input.aliases ?? []) {
    if (alias.alias !== input.rawModel) {
      continue
    }
    if (alias.provider != null && provider != null && alias.provider !== provider) {
      continue
    }
    ids.add(alias.modelId)
  }
  return [...ids]
}

function agreePoolId(matches: readonly AgentCandidateConfig[]): string | null {
  const poolIds = new Set(matches.map((candidate) => candidate.poolId))
  return poolIds.size === 1 ? matches[0].poolId : null
}

function hasProviderConstraint(
  candidate: AgentCandidateConfig,
  agent: string
): boolean {
  return candidateModelSurface(candidate, agent).providerConstraints.length > 0
}

export function resolveModelIdentity(input: ModelIdentityInput): ModelIdentity {
  const provider = input.provider ?? null
  const reasoningEffort = input.reasoningEffort ?? null
  const base: ModelIdentity = {
    rawModel: input.rawModel ?? null,
    provider,
    modelId: input.rawModel ?? null,
    reasoningEffort,
    candidateId: null,
    profile: null,
    poolId: null,
    match: 'none'
  }
  const rawModel = input.rawModel
  if (!rawModel) {
    return base
  }
  const candidates = (input.candidates ?? []).filter(
    (candidate) => candidate.agent === input.agent
  )

  // Exact recorded id first: a real model id is never re-interpreted through an alias.
  let matches = matchCandidates(candidates, input.agent, rawModel, provider)
  let resolvedModelId = rawModel
  let viaAlias = false
  if (matches.length === 0) {
    const aliasIds = resolveAliasModelIds(input, provider)
    if (aliasIds.length > 1) {
      return { ...base, modelId: null, match: 'ambiguous' }
    }
    if (aliasIds.length === 1) {
      resolvedModelId = aliasIds[0]
      matches = matchCandidates(candidates, input.agent, resolvedModelId, provider)
      viaAlias = matches.length > 0
    }
  }

  const identity = { ...base, modelId: resolvedModelId }
  if (matches.length === 0) {
    return identity
  }
  if (provider === null && matches.some((match) => hasProviderConstraint(match, input.agent))) {
    // A provider-scoped identity cannot be confirmed without the recorded
    // provider: a lone surviving candidate is still a guess (a deleted or
    // disabled candidate may have served the turn), so candidate and pool stay
    // empty unless several matches agree on the pool.
    return {
      ...identity,
      poolId: matches.length > 1 ? agreePoolId(matches) : null,
      match: 'ambiguous'
    }
  }
  if (matches.length === 1) {
    const only = matches[0]
    return {
      ...identity,
      candidateId: only.candidateId,
      profile: only.profile,
      poolId: agreePoolId(matches),
      match: viaAlias ? 'alias' : 'exact'
    }
  }
  return { ...identity, poolId: agreePoolId(matches), match: 'ambiguous' }
}
