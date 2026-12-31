import type {
  PoolManualActivityPolicy,
  PoolWindowObservation,
  QuotaRoutingCandidatesResult,
  QuotaRoutingRecommendOptions,
  QuotaRoutingStatus,
  RoutingDecisionSnapshot
} from '../../shared/agent-quota-routing-types'

export type QuotaRoutingApi = {
  recommend: (options?: QuotaRoutingRecommendOptions) => Promise<RoutingDecisionSnapshot>
  getStatus: () => Promise<QuotaRoutingStatus>
  listCandidates: () => Promise<QuotaRoutingCandidatesResult>
  reloadConfig: () => Promise<QuotaRoutingStatus>
  setPoolCooldown: (poolId: string, durationSec?: number, reason?: string) => Promise<boolean>
  clearPoolCooldown: (poolId: string) => Promise<boolean>
  setPoolManualActivityPolicy: (
    poolId: string,
    policy: PoolManualActivityPolicy
  ) => Promise<boolean>
  setPoolOffPeakOnly: (poolId: string, onlyDuringOffPeak: boolean) => Promise<boolean>
  reserveLaunch: (poolId: string, clientMutationId?: string) => Promise<void>
  releaseLaunch: (poolId: string, clientMutationId?: string) => Promise<void>
  setObservedWindow: (
    poolId: string,
    update: {
      primaryWindow?: PoolWindowObservation | null
      secondaryWindow?: PoolWindowObservation | null
    }
  ) => Promise<boolean>
}
