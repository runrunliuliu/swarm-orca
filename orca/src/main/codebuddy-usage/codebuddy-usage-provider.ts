import type { UsageProvider } from '../usage/usage-provider-contract'
import { scanCodebuddyUsageFiles } from './codebuddy-usage-scanner'
import type {
  CodebuddyUsageDailyAggregate,
  CodebuddyUsagePersistedFile,
  CodebuddyUsageSession
} from './types'

// v1: first persisted projection for CodeBuddy session JSONL logs.
export const CODEBUDDY_USAGE_SCHEMA_VERSION = 1

export const codebuddyUsageProvider = {
  id: 'codebuddy',
  label: 'CodeBuddy',
  schemaVersion: CODEBUDDY_USAGE_SCHEMA_VERSION,
  scan: scanCodebuddyUsageFiles
} satisfies UsageProvider<
  'processedFiles',
  CodebuddyUsagePersistedFile,
  CodebuddyUsageSession,
  CodebuddyUsageDailyAggregate
>
