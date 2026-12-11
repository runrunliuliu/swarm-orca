import { ipcRenderer } from 'electron'
import type { PreloadApi } from '../api-types'
import { createUsageProviderApi } from '../usage-provider-api'

/** CodeBuddy usage channels (issue #243): same shape as the other providers. */
export const codebuddyUsageApi = createUsageProviderApi(
  ipcRenderer,
  'codebuddyUsage'
) satisfies PreloadApi['codebuddyUsage']
