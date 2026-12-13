import { getRepoExecutionHostId, LOCAL_EXECUTION_HOST_ID } from '../../../../shared/execution-host'
import type { z } from 'zod'
import type { WorktreeCreate } from './worktree-create-schemas'
import type { OrcaRuntimeService } from '../../orca-runtime'
import { getInstalledAgentQuotaRoutingService } from '../../../quota-routing/service'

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
    throw new Error('auto_evolve requires an unmodified local default launch')
  }
  const recommendation = await quota?.takeAutoEvolveRecommendation(params.clientMutationId)
  if (
    !params.startupAgent ||
    !quota ||
    !recommendation ||
    recommendation.agent !== params.startupAgent
  ) {
    throw new Error(
      'auto_evolve launch refused: no verified quota recommendation bound to this clientMutationId'
    )
  }

  return (result: Awaited<ReturnType<OrcaRuntimeService['createManagedWorktree']>>) => {
    if (
      result.worktree.createdWithAgent !== recommendation.agent ||
      !result.startupTerminal?.spawned ||
      !result.startupTerminal.handle
    ) {
      quota.autoEvolve.disableAutoEvolvePath(recommendation.candidateId, recommendation.poolId)
    } else {
      quota.autoEvolve.noteAutoEvolveLaunch({
        ...recommendation,
        terminalHandle: result.startupTerminal.handle
      })
    }
  }
}
