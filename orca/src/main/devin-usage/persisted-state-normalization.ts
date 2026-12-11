import { DEVIN_USAGE_SCHEMA_VERSION } from './devin-usage-provider'
import type { DevinUsagePersistedState } from './types'

export function getDefaultDevinUsageState(): DevinUsagePersistedState {
  return {
    schemaVersion: DEVIN_USAGE_SCHEMA_VERSION,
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

export function normalizeDevinUsageState(
  state: DevinUsagePersistedState
): DevinUsagePersistedState {
  // Why: a cache from another schema cannot be trusted; rescan but keep the opt-in.
  if (state.schemaVersion !== DEVIN_USAGE_SCHEMA_VERSION) {
    const defaults = getDefaultDevinUsageState()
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
