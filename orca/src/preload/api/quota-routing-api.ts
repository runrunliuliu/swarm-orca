import type {
  PoolWindowObservation,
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
  setObservedWindow: (
    poolId: string,
    update: {
      primaryWindow?: PoolWindowObservation | null
      secondaryWindow?: PoolWindowObservation | null
    }
  ) => Promise<boolean>
}
