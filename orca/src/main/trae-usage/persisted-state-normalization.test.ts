import { describe, expect, it } from 'vitest'
import { getDefaultTraeUsageState, normalizeTraeUsageState } from './persisted-state-normalization'
import { TRAE_USAGE_SCHEMA_VERSION } from './trae-usage-provider'
import type { TraeUsagePersistedState } from './types'

function persistedState(overrides: Partial<TraeUsagePersistedState> = {}): TraeUsagePersistedState {
  return { ...getDefaultTraeUsageState(), ...overrides }
}

describe('normalizeTraeUsageState', () => {
  it('drops a pre-telemetry cache so the rescan rebuilds cache coverage', () => {
    const stale = persistedState({
      schemaVersion: TRAE_USAGE_SCHEMA_VERSION - 1,
      processedFiles: [
        {
          path: '/sessions/rollout-old.jsonl',
          mtimeMs: 1,
          size: 2,
          sessions: [],
          dailyAggregates: [],
          ownedEventKeys: ['k'],
          hasDeferredClaims: false
        }
      ],
      sessions: [
        {
          sessionId: 's1',
          firstTimestamp: '2026-12-21T00:00:00Z',
          lastTimestamp: '2026-12-21T01:00:00Z',
          primaryModel: null,
          hasMixedModels: false,
          primaryProjectLabel: 'p',
          hasMixedLocations: false,
          primaryWorktreeId: null,
          primaryRepoId: null,
          eventCount: 1,
          totalInputTokens: 10,
          totalCachedInputTokens: 0,
          unmeasuredInputTokens: 10,
          cacheReportedEvents: 0,
          totalOutputTokens: 5,
          totalReasoningOutputTokens: 0,
          totalTokens: 15,
          locationBreakdown: [],
          modelBreakdown: [],
          locationModelBreakdown: []
        }
      ],
      scanState: {
        enabled: true,
        lastScanStartedAt: 1,
        lastScanCompletedAt: 2,
        lastScanError: null
      }
    })

    const normalized = normalizeTraeUsageState(stale)

    expect(normalized.schemaVersion).toBe(TRAE_USAGE_SCHEMA_VERSION)
    expect(normalized.processedFiles).toEqual([])
    expect(normalized.sessions).toEqual([])
    expect(normalized.dailyAggregates).toEqual([])
    // The opt-in survives the reset; the stale projection does not.
    expect(normalized.scanState.enabled).toBe(true)
  })
})
