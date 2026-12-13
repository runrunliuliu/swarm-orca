import { rankCandidates } from '../../../../shared/agent-quota-ranker'
import {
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
        taskTier: params.taskTier,
        requiredCapabilities: params.requiredCapabilities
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
    handler: (params, { runtime }) =>
      runtime.readRuntimeQuotaRoutingCandidates(params.worktree)
  })
]
