import { ipcRenderer } from 'electron'
import type { PreloadApi } from '../api-types'
import { createUsageProviderApi } from '../usage-provider-api'

/** Trae usage channels: same shape as the other providers. */
export const traeUsageApi = createUsageProviderApi(ipcRenderer, 'traeUsage') satisfies PreloadApi['traeUsage']
