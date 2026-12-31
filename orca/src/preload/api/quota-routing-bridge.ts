import { ipcRenderer } from 'electron'
import type {
  PoolManualActivityPolicy,
  PoolWindowObservation,
  QuotaRoutingCandidatesResult,
  QuotaRoutingRecommendOptions,
  QuotaRoutingStatus,
  RoutingDecisionSnapshot
} from '../../shared/agent-quota-routing-types'
import type { PreloadApi } from '../api-types'

export const quotaRoutingApi = {
  recommend: (options?: QuotaRoutingRecommendOptions): Promise<RoutingDecisionSnapshot> =>
    ipcRenderer.invoke('quotaRouting:recommend', options),
  getStatus: (): Promise<QuotaRoutingStatus> => ipcRenderer.invoke('quotaRouting:getStatus'),
  listCandidates: (): Promise<QuotaRoutingCandidatesResult> =>
    ipcRenderer.invoke('quotaRouting:listCandidates'),
  reloadConfig: (): Promise<QuotaRoutingStatus> => ipcRenderer.invoke('quotaRouting:reloadConfig'),
  setPoolCooldown: (poolId: string, durationSec?: number, reason?: string): Promise<boolean> =>
    ipcRenderer.invoke('quotaRouting:setPoolCooldown', poolId, durationSec, reason),
  clearPoolCooldown: (poolId: string): Promise<boolean> =>
    ipcRenderer.invoke('quotaRouting:clearPoolCooldown', poolId),
  setPoolManualActivityPolicy: (
    poolId: string,
    policy: PoolManualActivityPolicy
  ): Promise<boolean> =>
    ipcRenderer.invoke('quotaRouting:setPoolManualActivityPolicy', poolId, policy),
  setPoolOffPeakOnly: (poolId: string, onlyDuringOffPeak: boolean): Promise<boolean> =>
    ipcRenderer.invoke('quotaRouting:setPoolOffPeakOnly', poolId, onlyDuringOffPeak),
  reserveLaunch: (poolId: string, clientMutationId?: string): Promise<void> =>
    ipcRenderer.invoke('quotaRouting:reserveLaunch', poolId, clientMutationId),
  releaseLaunch: (poolId: string, clientMutationId?: string): Promise<void> =>
    ipcRenderer.invoke('quotaRouting:releaseLaunch', poolId, clientMutationId),
  setObservedWindow: (
    poolId: string,
    update: {
      primaryWindow?: PoolWindowObservation | null
      secondaryWindow?: PoolWindowObservation | null
    }
  ): Promise<boolean> => ipcRenderer.invoke('quotaRouting:setObservedWindow', poolId, update)
} satisfies PreloadApi['quotaRouting']
