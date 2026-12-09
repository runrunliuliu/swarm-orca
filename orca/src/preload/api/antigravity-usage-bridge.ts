import { ipcRenderer } from 'electron'
import type { PreloadApi } from '../api-types'
import { createUsageProviderApi } from '../usage-provider-api'

/**
 * Antigravity (`agy`) usage channels (issue #211 P1). Same shape and same channel suffixes as
 * the other five sources — `usage-provider-api.ts` builds the whole surface from the prefix, so
 * this file stays a one-liner plus its reason for existing.
 */
export const antigravityUsageApi = createUsageProviderApi(
  ipcRenderer,
  'antigravityUsage'
) satisfies PreloadApi['antigravityUsage']
