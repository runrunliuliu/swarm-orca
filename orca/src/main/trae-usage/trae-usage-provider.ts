import type { UsageProvider } from '../usage/usage-provider-contract'
import { scanTraeUsageFiles } from './trae-usage-scanner'
import type {
  TraeUsageDailyAggregate,
  TraeUsagePersistedFile,
  TraeUsageSession
} from './types'

// v1: first persisted projection for Trae CLI rollout JSONL logs.
export const TRAE_USAGE_SCHEMA_VERSION = 1

export const traeUsageProvider = {
  id: 'trae',
  label: 'Trae',
  schemaVersion: TRAE_USAGE_SCHEMA_VERSION,
  scan: scanTraeUsageFiles
} satisfies UsageProvider<'processedFiles', TraeUsagePersistedFile, TraeUsageSession, TraeUsageDailyAggregate>
