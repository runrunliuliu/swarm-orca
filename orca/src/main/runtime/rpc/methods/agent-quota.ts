import { rankCandidates } from '../../../../shared/agent-quota-ranker'
import {
  AgentQuotaLaunchOutcomeParams,
  AgentQuotaListCandidatesParams,
  AgentQuotaRecommendParams
} from '../../../../shared/rpc-contract/agent-quota-params'
import { getInstalledAgentQuotaRoutingService } from '../../../quota-routing/service'
import { defineMethod } from '../core'

export const AGENT_QUOTA_METHODS = [
  defineMethod({
    name: 'agent.quota.recommend',
    params: AgentQuotaRecommendParams,
    handler: (params) => {
      const options = {
        autoEvolveCandidate: params.autoEvolveCandidate,
        autoEvolvePoolConstraint: params.autoEvolvePoolConstraint,
        taskTier: params.taskTier,
        requiredCapabilities: params.requiredCapabilities,
        mode: params.mode,
        clientMutationId: params.clientMutationId
      }
      const service = getInstalledAgentQuotaRoutingService()
      if (!service) {
        return rankCandidates({ pools: [], candidates: [], poolSnapshots: {}, ...options })
      }
      return service.recommend(options)
    }
  }),
  defineMethod({
    // Why (issue #289): a paired client's delivery dialog reads the executing
    // host's unranked routing candidates; the worktree selector resolves which
    // of this host's routes (local, WSL, nested SSH) owns it.
    name: 'agent.quota.listCandidates',
    params: AgentQuotaListCandidatesParams,
    handler: (params, { runtime }) => runtime.readRuntimeQuotaRoutingCandidates(params.worktree)
  }),
  defineMethod({
    // AE-02 post-launch check: the auto-evolve caller names the terminal the
    // gate approved; the host reads the real status row itself — a pool or
    // model mismatch disables that launch path for later auto requests.
    name: 'agent.quota.launchOutcome',
    params: AgentQuotaLaunchOutcomeParams,
    handler: async (params) => {
      const service = getInstalledAgentQuotaRoutingService()
      if (!service) {
        return { status: 'unknown_launch' }
      }
      service.reloadConfig()
      // Bounded async prepare (e.g. Devin sessions.db) before the synchronous
      // outcome read; agents without it simply stay pending.
      await service.prepareAutoEvolveLaunchOutcome(params.terminalHandle)
      return service.autoEvolve.recordLaunchOutcome({ terminalHandle: params.terminalHandle })
    }
  })
]
