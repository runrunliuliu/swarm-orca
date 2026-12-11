import { CODEBUDDY_USAGE_SCHEMA_VERSION } from './codebuddy-usage-provider'
import type { CodebuddyUsagePersistedState } from './types'

export function getDefaultCodebuddyUsageState(): CodebuddyUsagePersistedState {
  return {
    schemaVersion: CODEBUDDY_USAGE_SCHEMA_VERSION,
    worktreeFingerprint: null,
    processedFiles: [],
    sessions: [],
    dailyAggregates: [],
    scanState: {
      enabled: false,
      lastScanStartedAt: null,
      lastScanCompletedAt: null,
      lastScanError: null
    }
  }
}

export function normalizeCodebuddyUsageState(
  state: CodebuddyUsagePersistedState
): CodebuddyUsagePersistedState {
  // Why: a cache from another schema cannot be trusted; rescan but keep the opt-in.
  if (state.schemaVersion !== CODEBUDDY_USAGE_SCHEMA_VERSION) {
    const defaults = getDefaultCodebuddyUsageState()
    return {
      ...defaults,
      scanState: { ...defaults.scanState, enabled: state.scanState?.enabled ?? false }
    }
  }
  return {
    ...state,
    processedFiles: (state.processedFiles ?? []).map((file) => ({
      ...file,
      sessions: file.sessions ?? [],
      dailyAggregates: file.dailyAggregates ?? [],
      ownedEventKeys: file.ownedEventKeys ?? [],
      hasDeferredClaims: file.hasDeferredClaims ?? true
    })),
    sessions: state.sessions ?? [],
    dailyAggregates: state.dailyAggregates ?? []
  }
}
