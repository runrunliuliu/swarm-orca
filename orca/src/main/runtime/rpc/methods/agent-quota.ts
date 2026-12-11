import { rankCandidates } from '../../../../shared/agent-quota-ranker'
import { AgentQuotaRecommendParams } from '../../../../shared/rpc-contract/agent-quota-params'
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
  })
]
