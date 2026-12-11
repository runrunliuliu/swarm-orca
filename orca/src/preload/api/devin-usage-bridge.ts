import { ipcRenderer } from 'electron'
import type { PreloadApi } from '../api-types'
import { createUsageProviderApi } from '../usage-provider-api'

/** Devin CLI usage channels (issue #243): same shape as the other providers. */
export const devinUsageApi = createUsageProviderApi(
  ipcRenderer,
  'devinUsage'
) satisfies PreloadApi['devinUsage']
