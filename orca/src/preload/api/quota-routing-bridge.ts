import { ipcRenderer } from 'electron'
import type {
  QuotaRoutingRecommendOptions,
  QuotaRoutingStatus,
  RoutingDecisionSnapshot
} from '../../shared/agent-quota-routing-types'
import type { PreloadApi } from '../api-types'

export const quotaRoutingApi = {
  recommend: (options?: QuotaRoutingRecommendOptions): Promise<RoutingDecisionSnapshot> =>
    ipcRenderer.invoke('quotaRouting:recommend', options),
  getStatus: (): Promise<QuotaRoutingStatus> => ipcRenderer.invoke('quotaRouting:getStatus'),
  reloadConfig: (): Promise<QuotaRoutingStatus> => ipcRenderer.invoke('quotaRouting:reloadConfig'),
  setPoolCooldown: (poolId: string, durationSec?: number, reason?: string): Promise<boolean> =>
    ipcRenderer.invoke('quotaRouting:setPoolCooldown', poolId, durationSec, reason),
  clearPoolCooldown: (poolId: string): Promise<boolean> =>
    ipcRenderer.invoke('quotaRouting:clearPoolCooldown', poolId),
  reserveLaunch: (poolId: string): Promise<void> =>
    ipcRenderer.invoke('quotaRouting:reserveLaunch', poolId)
} satisfies PreloadApi['quotaRouting']
