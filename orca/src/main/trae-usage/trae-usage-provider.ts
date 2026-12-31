import type { UsageProvider } from '../usage/usage-provider-contract'
import { scanTraeUsageFiles } from './trae-usage-scanner'
import type { TraeUsageDailyAggregate, TraeUsagePersistedFile, TraeUsageSession } from './types'

// v1: first persisted projection for Trae CLI rollout JSONL logs.
// v2: rollup records carry cache-telemetry coverage (unmeasured vs measured-0).
export const TRAE_USAGE_SCHEMA_VERSION = 2

export const traeUsageProvider = {
  id: 'trae',
  label: 'Trae',
  schemaVersion: TRAE_USAGE_SCHEMA_VERSION,
  scan: scanTraeUsageFiles
} satisfies UsageProvider<
  'processedFiles',
  TraeUsagePersistedFile,
  TraeUsageSession,
  TraeUsageDailyAggregate
>
