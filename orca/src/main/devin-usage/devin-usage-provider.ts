import type { UsageProvider } from '../usage/usage-provider-contract'
import { scanDevinUsageFiles } from './devin-usage-scanner'
import type { DevinUsageDailyAggregate, DevinUsagePersistedFile, DevinUsageSession } from './types'

// v1: first persisted projection for Devin ATIF transcripts.
export const DEVIN_USAGE_SCHEMA_VERSION = 1

export const devinUsageProvider = {
  id: 'devin',
  label: 'Devin',
  schemaVersion: DEVIN_USAGE_SCHEMA_VERSION,
  scan: scanDevinUsageFiles
} satisfies UsageProvider<
  'processedFiles',
  DevinUsagePersistedFile,
  DevinUsageSession,
  DevinUsageDailyAggregate
>
