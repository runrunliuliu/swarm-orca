import { ipcRenderer } from 'electron'
import type { UsageProviderCatalog } from '../../shared/pi-usage-types'
import type { PreloadApi } from '../api-types'
import { createUsageProviderApi } from '../usage-provider-api'

export const piUsageApi = createUsageProviderApi(
  ipcRenderer,
  'piUsage'
) satisfies PreloadApi['piUsage']

/**
 * Scanner catalog (issue #211 P1): one call returns every provider's label, detection
 * result and scan state, so the renderer never holds its own provider list.
 */
export const usageProviderCatalogApi: PreloadApi['usageProviderCatalog'] = {
  get: (): Promise<UsageProviderCatalog> => ipcRenderer.invoke('usageProviderCatalog:get')
}
