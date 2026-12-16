import type {
  AgentCandidateConfig,
  CandidateSkipReason
} from '../../shared/agent-quota-routing-types'

// Auto-evolve AE-02 (design: swarm/docs/design/auto-evolve/development-plan.md §M0).
// A candidate is on the verified default launch path only when its
// (agent, profile, modelId) quadruple equals what a no-override launch
// actually runs, proven by INDEPENDENT default evidence — never by the
// candidate config itself. No evidence means unverifiable, and unverifiable
// means refused: there is no preview-only launch.

/** What a launch with no explicit profile/model override actually runs, as
 *  re-read from the agent's own configuration immediately before ranking. */
export type DefaultLaunchIdentity = {
  /** Profile flag the default launch uses; 'default' means no --profile. */
  profile: string
  /** Model the default launch runs; null when the provider decides. */
  modelId: string | null
}

/** Exact quadruple match: profile AND pinned model must equal the observed
 *  defaults. A candidate that pins a model the default does not run — or
 *  vice versa — is a different path and stays unverifiable in P0. */
export function matchesDefaultLaunchIdentity(
  candidate: AgentCandidateConfig,
  identity: DefaultLaunchIdentity
): boolean {
  return (
    candidate.profile === identity.profile &&
    !!identity.modelId &&
    candidate.modelId === identity.modelId
  )
}

/** Pre-ranking gate for `mode: 'auto'`. */
export function evaluateLaunchPathGate(params: {
  candidate: AgentCandidateConfig
  identity: DefaultLaunchIdentity | null
  disabledCandidateIds: ReadonlySet<string>
}): CandidateSkipReason | null {
  const { candidate, identity, disabledCandidateIds } = params
  if (disabledCandidateIds.has(candidate.candidateId)) {
    return 'launch_path_disabled'
  }
  if (identity === null || !matchesDefaultLaunchIdentity(candidate, identity)) {
    return 'launch_path_unverified'
  }
  return null
}

export type AutoLaunchIdentityVerdict =
  | { status: 'verified'; poolId: string }
  | { status: 'mismatch'; expectedPoolId: string; observedPoolId: string | null }
  | { status: 'unverified' }

/** Post-launch identity check. The observed model must attribute to the SAME
 *  pool the launch was admitted against AND match the model the verified
 *  quadruple pinned — a same-pool model drift is still a mismatch and
 *  disables the path. An unattributed model is `unverified` (resolvers can
 *  lag), never a pass. */
export function evaluateLaunchIdentity(params: {
  observedAgent: string | null
  observedModel: string | null
  expected: { agent: string; poolId: string; modelId: string | null }
  resolvePoolId: (agent: string, model: string) => string | null
}): AutoLaunchIdentityVerdict {
  const { expected } = params
  if (params.observedAgent !== null && params.observedAgent !== expected.agent) {
    return { status: 'mismatch', expectedPoolId: expected.poolId, observedPoolId: null }
  }
  // A present-but-different model is a real contradiction even while the agent
  // row is still missing: fail closed instead of treating it as pending.
  if (params.observedModel && expected.modelId && params.observedModel !== expected.modelId) {
    const observedPoolId =
      params.observedAgent === expected.agent
        ? params.resolvePoolId(expected.agent, params.observedModel)
        : null
    return { status: 'mismatch', expectedPoolId: expected.poolId, observedPoolId }
  }
  if (!params.observedAgent || !params.observedModel || !expected.modelId) {
    return { status: 'unverified' }
  }
  const observedPoolId = params.resolvePoolId(expected.agent, params.observedModel)
  if (observedPoolId === null) {
    return { status: 'unverified' }
  }
  if (observedPoolId !== expected.poolId) {
    return { status: 'mismatch', expectedPoolId: expected.poolId, observedPoolId }
  }
  return { status: 'verified', poolId: observedPoolId }
}
