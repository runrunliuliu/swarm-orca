import { getRepoExecutionHostId, LOCAL_EXECUTION_HOST_ID } from '../../../../shared/execution-host'
import type { z } from 'zod'
import type { WorktreeCreate } from './worktree-create-schemas'
import type { OrcaRuntimeService } from '../../orca-runtime'
import { getInstalledAgentQuotaRoutingService } from '../../../quota-routing/service'
import { matchesSelection } from '../../../quota-routing/auto-evolve-launches'
import {
  autoEvolveLaunchAgentArgs,
  hasAutoEvolveLaunchSpec
} from '../../../quota-routing/auto-evolve-agent-specs'

export async function admitAutoEvolve(
  params: z.infer<typeof WorktreeCreate>,
  repo: Parameters<typeof getRepoExecutionHostId>[0]
) {
  const quota = getInstalledAgentQuotaRoutingService()
  if (
    getRepoExecutionHostId(repo) !== LOCAL_EXECUTION_HOST_ID ||
    params.startupCommand ||
    params.startupEnv ||
    params.startupLaunchConfig ||
    params.startupDraft ||
    (params.createdWithAgent && params.createdWithAgent !== params.startupAgent)
  ) {
    throw new Error('auto_evolve requires a host-built local launch')
  }
  const recommendation = await quota?.takeAutoEvolveRecommendation(params.clientMutationId)
  if (!quota || !recommendation) {
    throw new Error(
      'auto_evolve launch refused: no verified quota recommendation bound to this clientMutationId'
    )
  }

  const explicit = recommendation.explicit
  const requested = params.autoEvolveCandidate
  const disable = () =>
    quota.autoEvolve.disableAutoEvolvePath(recommendation.candidateId, recommendation.poolId)
  if (
    recommendation.agent !== params.startupAgent ||
    (explicit ? !requested || !matchesSelection(explicit, requested) : requested !== undefined)
  ) {
    disable()
    throw new Error('auto_evolve selection differs from the bound recommendation')
  }
  const checkReceipt = (
    result: Awaited<ReturnType<OrcaRuntimeService['createManagedWorktree']>>
  ) => {
    if (
      result.worktree.createdWithAgent !== recommendation.agent ||
      !result.startupTerminal?.spawned ||
      !result.startupTerminal.handle
    ) {
      disable()
      return undefined
    }
    quota.autoEvolve.noteAutoEvolveLaunch({
      ...recommendation,
      terminalHandle: result.startupTerminal.handle,
      // The workspace this launch binds is what identifies it when the agent
      // reports no hook event at all (issue #857).
      workingDirectory: result.worktree.path
    })
    return explicit
  }
  // Every bound recommendation that pins a model launches with the per-agent
  // args the spec registry builds — explicit selections and auto-selected
  // candidates alike, so the launched model is the verified one rather than
  // whatever the agent's own default happens to be. An explicit selection or
  // a pinned candidate that cannot produce args fails closed.
  const modelId = recommendation.modelId ?? null
  const startupAgentArgs =
    modelId !== null && hasAutoEvolveLaunchSpec(recommendation.agent)
      ? autoEvolveLaunchAgentArgs(recommendation.agent, {
          profile: recommendation.profile,
          modelId
        })
      : null
  if ((explicit || modelId !== null) && startupAgentArgs === null) {
    disable()
    throw new Error(`auto_evolve has no verifiable launch args for agent ${recommendation.agent}`)
  }
  return {
    checkReceipt,
    ...(startupAgentArgs !== null ? { startupAgentArgs, onFailure: disable } : {})
  }
}
