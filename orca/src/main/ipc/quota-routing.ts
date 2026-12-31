import { ipcMain } from 'electron'
import { rankCandidates } from '../../shared/agent-quota-ranker'
import type {
  PoolManualActivityPolicy,
  PoolWindowObservation,
  QuotaRoutingCandidatesResult,
  QuotaRoutingRecommendOptions,
  QuotaRoutingStatus,
  RoutingDecisionSnapshot
} from '../../shared/agent-quota-routing-types'
import { getInstalledAgentQuotaRoutingService } from '../quota-routing/service'

function emptyDecision(options?: QuotaRoutingRecommendOptions): RoutingDecisionSnapshot {
  return rankCandidates({
    pools: [],
    candidates: [],
    poolSnapshots: {},
    taskTier: options?.taskTier,
    requiredCapabilities: options?.requiredCapabilities,
    mode: options?.mode ?? 'advisory',
    allowUnknownInAuto: options?.allowUnknownInAuto
  })
}

function emptyStatus(): QuotaRoutingStatus {
  return {
    configPath: '',
    configLoaded: false,
    configError: null,
    poolCount: 0,
    candidateCount: 0,
    pools: [],
    candidates: []
  }
}

export function registerQuotaRoutingHandlers(): void {
  ipcMain.handle(
    'quotaRouting:recommend',
    (_event, options?: QuotaRoutingRecommendOptions): Promise<RoutingDecisionSnapshot> => {
      const service = getInstalledAgentQuotaRoutingService()
      if (!service) {
        return Promise.resolve(emptyDecision(options))
      }
      return service.recommend(options)
    }
  )

  ipcMain.handle('quotaRouting:getStatus', (): Promise<QuotaRoutingStatus> => {
    const service = getInstalledAgentQuotaRoutingService()
    return service ? service.getStatus() : Promise.resolve(emptyStatus())
  })

  ipcMain.handle('quotaRouting:listCandidates', (): QuotaRoutingCandidatesResult => {
    const service = getInstalledAgentQuotaRoutingService()
    // No installed service means no routing config on this host — the same
    // answer as a missing file, so callers take the #250 fallback.
    return service ? service.listCandidates() : { status: 'missing', candidates: [] }
  })

  ipcMain.handle('quotaRouting:reloadConfig', (): Promise<QuotaRoutingStatus> => {
    const service = getInstalledAgentQuotaRoutingService()
    if (!service) {
      return Promise.resolve(emptyStatus())
    }
    service.reloadConfig()
    return service.getStatus()
  })

  ipcMain.handle(
    'quotaRouting:setPoolCooldown',
    (_event, poolId: string, durationSec?: number, reason?: string): boolean => {
      const service = getInstalledAgentQuotaRoutingService()
      return service ? service.setPoolCooldown(poolId, durationSec, reason) : false
    }
  )

  ipcMain.handle('quotaRouting:clearPoolCooldown', (_event, poolId: string): boolean => {
    const service = getInstalledAgentQuotaRoutingService()
    return service ? service.clearPoolCooldown(poolId) : false
  })

  ipcMain.handle(
    'quotaRouting:setPoolManualActivityPolicy',
    (_event, poolId: string, policy: PoolManualActivityPolicy): boolean => {
      const service = getInstalledAgentQuotaRoutingService()
      return service ? service.setPoolManualActivityPolicy(poolId, policy) : false
    }
  )

  ipcMain.handle(
    'quotaRouting:setPoolOffPeakOnly',
    (_event, poolId: string, onlyDuringOffPeak: boolean): boolean => {
      const service = getInstalledAgentQuotaRoutingService()
      return service ? service.setPoolOffPeakOnly(poolId, onlyDuringOffPeak) : false
    }
  )

  ipcMain.handle(
    'quotaRouting:reserveLaunch',
    (_event, poolId: string, clientMutationId?: string): void => {
      getInstalledAgentQuotaRoutingService()?.reserveLaunch(poolId, undefined, clientMutationId)
    }
  )

  ipcMain.handle(
    'quotaRouting:releaseLaunch',
    (_event, poolId: string, clientMutationId?: string): void => {
      getInstalledAgentQuotaRoutingService()?.releaseLaunch(poolId, clientMutationId)
    }
  )

  ipcMain.handle(
    'quotaRouting:setObservedWindow',
    (
      _event,
      poolId: string,
      update: {
        primaryWindow?: PoolWindowObservation | null
        secondaryWindow?: PoolWindowObservation | null
      }
    ): boolean => {
      const service = getInstalledAgentQuotaRoutingService()
      return service ? service.recordObservedWindow(poolId, update) : false
    }
  )
}
