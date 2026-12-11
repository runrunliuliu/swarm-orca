import type {
  QuotaRoutingRecommendOptions,
  QuotaRoutingStatus,
  RoutingDecisionSnapshot
} from '../../shared/agent-quota-routing-types'

export type QuotaRoutingApi = {
  recommend: (options?: QuotaRoutingRecommendOptions) => Promise<RoutingDecisionSnapshot>
  getStatus: () => Promise<QuotaRoutingStatus>
  reloadConfig: () => Promise<QuotaRoutingStatus>
  setPoolCooldown: (poolId: string, durationSec?: number, reason?: string) => Promise<boolean>
  clearPoolCooldown: (poolId: string) => Promise<boolean>
  reserveLaunch: (poolId: string) => Promise<void>
}
