import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, vi } from 'vitest'
import type { Mock } from 'vitest'
import { scanCodexUsageFilesViaWorker } from '../usage/usage-scan-worker-spawn'
import { CodexUsageStore, initCodexUsagePath } from './store'
import type {
  CodexLongContextTokens,
  CodexUsageDailyAggregate,
  CodexUsagePersistedState,
  CodexUsageSession
} from './types'

export function createEmptyScanResult() {
  return {
    processedFiles: [],
    sessions: [],
    dailyAggregates: []
  }
}

/** The ten token fields every usage row kind shares (event/daily/location/model/locationModel). */
export type UsageTokenCounts = {
  eventCount: number
  inputTokens: number
  cachedInputTokens: number
  outputTokens: number
  reasoningOutputTokens: number
  totalTokens: number
  hasInferredPricing: boolean
} & CodexLongContextTokens

export function usageTokenCounts(overrides: Partial<UsageTokenCounts> = {}): UsageTokenCounts {
  return {
    eventCount: 1,
    inputTokens: 1000,
    cachedInputTokens: 400,
    outputTokens: 250,
    reasoningOutputTokens: 100,
    totalTokens: 1250,
    hasInferredPricing: false,
    longContextInputTokens: 0,
    longContextCachedInputTokens: 0,
    longContextOutputTokens: 0,
    ...overrides
  }
}

export function createDailyAggregate(
  overrides: Partial<CodexUsageDailyAggregate> = {}
): CodexUsageDailyAggregate {
  return {
    day: '2026-04-09',
    model: 'gpt-5',
    projectKey: 'worktree:repo-1::/workspace/repo',
    projectLabel: 'Repo',
    repoId: 'repo-1',
    worktreeId: 'repo-1::/workspace/repo',
    ...usageTokenCounts(),
    ...overrides
  }
}

type SessionLocationSpec = {
  locationKey: string
  projectLabel: string
  repoId: string | null
  worktreeId: string | null
  tokens?: Partial<UsageTokenCounts>
}

type SessionModelSpec = {
  modelKey: string
  modelLabel?: string
  tokens?: Partial<UsageTokenCounts>
}

type SessionLocationModelSpec = {
  locationKey: string
  modelKey: string
  modelLabel?: string
  tokens?: Partial<UsageTokenCounts>
}

/**
 * A session whose nested breakdowns stay consistent: `modelBreakdown` comes from `models`,
 * `locationBreakdown` from `locations`, and `locationModelBreakdown` pairs them explicitly.
 * Session totals are the sum of the location rows, matching how the scanner aggregates them.
 */
export function createUsageSession(options: {
  sessionId?: string
  firstTimestamp?: string
  lastTimestamp?: string
  primaryModel?: string | null
  primaryProjectLabel?: string
  primaryWorktreeId?: string | null
  primaryRepoId?: string | null
  hasMixedModels?: boolean
  hasMixedLocations?: boolean
  locations: SessionLocationSpec[]
  models: SessionModelSpec[]
  locationModels: SessionLocationModelSpec[]
}): CodexUsageSession {
  const locations = options.locations.map((spec) => ({
    locationKey: spec.locationKey,
    projectLabel: spec.projectLabel,
    repoId: spec.repoId,
    worktreeId: spec.worktreeId,
    ...usageTokenCounts(spec.tokens)
  }))
  const modelSpecs = new Map(options.models.map((spec) => [spec.modelKey, spec]))
  const models = options.models.map((spec) => ({
    modelKey: spec.modelKey,
    modelLabel: spec.modelLabel ?? spec.modelKey,
    ...usageTokenCounts(spec.tokens)
  }))
  const locationModels = options.locationModels.map((spec) => {
    const location = locations.find((entry) => entry.locationKey === spec.locationKey)
    const modelSpec = modelSpecs.get(spec.modelKey)
    const model = models.find((entry) => entry.modelKey === spec.modelKey)
    if (!location || !modelSpec || !model) {
      throw new Error(
        `locationModels entry (${spec.locationKey}, ${spec.modelKey}) matches no location/model`
      )
    }
    return {
      locationKey: spec.locationKey,
      modelKey: spec.modelKey,
      modelLabel: spec.modelLabel ?? spec.modelKey,
      repoId: location.repoId,
      worktreeId: location.worktreeId,
      // A pair normally carries its model's share; override only when it differs.
      ...usageTokenCounts(spec.tokens ?? modelSpec.tokens)
    }
  })
  const total = (pick: (entry: UsageTokenCounts) => number) =>
    locations.reduce((sum, entry) => sum + pick(entry), 0)
  const firstLocation = locations[0]
  return {
    sessionId: options.sessionId ?? 'session-1',
    firstTimestamp: options.firstTimestamp ?? '2026-04-09T10:00:00.000Z',
    lastTimestamp: options.lastTimestamp ?? '2026-04-09T10:10:00.000Z',
    primaryModel:
      options.primaryModel !== undefined
        ? options.primaryModel
        : models.length === 1
          ? models[0].modelKey
          : 'Mixed models',
    hasMixedModels: options.hasMixedModels ?? models.length > 1,
    primaryProjectLabel: options.primaryProjectLabel ?? firstLocation?.projectLabel ?? '',
    hasMixedLocations: options.hasMixedLocations ?? locations.length > 1,
    primaryWorktreeId:
      options.primaryWorktreeId !== undefined
        ? options.primaryWorktreeId
        : (firstLocation?.worktreeId ?? null),
    primaryRepoId:
      options.primaryRepoId !== undefined ? options.primaryRepoId : (firstLocation?.repoId ?? null),
    eventCount: total((entry) => entry.eventCount),
    totalInputTokens: total((entry) => entry.inputTokens),
    totalCachedInputTokens: total((entry) => entry.cachedInputTokens),
    totalOutputTokens: total((entry) => entry.outputTokens),
    totalReasoningOutputTokens: total((entry) => entry.reasoningOutputTokens),
    totalTokens: total((entry) => entry.totalTokens),
    hasInferredPricing: locations.some((entry) => entry.hasInferredPricing),
    longContextInputTokens: total((entry) => entry.longContextInputTokens),
    longContextCachedInputTokens: total((entry) => entry.longContextCachedInputTokens),
    longContextOutputTokens: total((entry) => entry.longContextOutputTokens),
    locationBreakdown: locations,
    modelBreakdown: models,
    locationModelBreakdown: locationModels
  }
}

/** One completed session in `worktreeId`, shaped for automation-run attribution. */
export function createWorktreeUsageSession(worktreeId: string) {
  const tokens = {
    eventCount: 1,
    inputTokens: 1000,
    cachedInputTokens: 400,
    outputTokens: 250,
    reasoningOutputTokens: 100,
    totalTokens: 1250,
    hasInferredPricing: false,
    longContextInputTokens: 0,
    longContextCachedInputTokens: 0,
    longContextOutputTokens: 0
  }
  return {
    sessionId: 'session-1',
    firstTimestamp: '2026-04-10T15:00:00.000Z',
    lastTimestamp: '2026-04-10T15:05:00.000Z',
    primaryModel: 'gpt-5',
    hasMixedModels: false,
    primaryProjectLabel: 'Repo',
    hasMixedLocations: false,
    primaryWorktreeId: worktreeId,
    primaryRepoId: 'repo-1',
    totalInputTokens: 1000,
    totalCachedInputTokens: 400,
    totalOutputTokens: 250,
    totalReasoningOutputTokens: 100,
    ...tokens,
    locationBreakdown: [
      {
        locationKey: `worktree:${worktreeId}`,
        projectLabel: 'Repo',
        repoId: 'repo-1',
        worktreeId,
        ...tokens
      }
    ],
    modelBreakdown: [{ modelKey: 'gpt-5', modelLabel: 'gpt-5', ...tokens }],
    locationModelBreakdown: [
      {
        locationKey: `worktree:${worktreeId}`,
        modelKey: 'gpt-5',
        modelLabel: 'gpt-5',
        repoId: 'repo-1',
        worktreeId,
        ...tokens
      }
    ]
  }
}

export function createStoreWithState(state: Partial<CodexUsagePersistedState>): CodexUsageStore {
  const store = new CodexUsageStore({
    getRepos: () => [],
    getAllWorktreeMeta: () => ({})
  })

  ;(store as unknown as { state: CodexUsagePersistedState }).state = {
    schemaVersion: 1,
    worktreeFingerprint: null,
    processedFiles: [],
    sessions: [],
    dailyAggregates: [],
    scanState: {
      enabled: false,
      lastScanStartedAt: null,
      lastScanCompletedAt: null,
      lastScanError: null
    },
    ...state
  }

  return store
}

/** Registers the shared temp-userdata + fake-timer lifecycle; caller owns the hoisted electron mock. */
export function setupCodexUsageStoreEnv(getPathMock: Mock): { tempUserData: string } {
  const env = { tempUserData: '' }

  beforeEach(() => {
    env.tempUserData = mkdtempSync(join(tmpdir(), 'orca-codex-usage-store-'))
    getPathMock.mockReturnValue(env.tempUserData)
    initCodexUsagePath()
    vi.mocked(scanCodexUsageFilesViaWorker).mockReset()
    vi.mocked(scanCodexUsageFilesViaWorker).mockResolvedValue(createEmptyScanResult())
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-04-10T12:00:00.000-04:00'))
  })

  afterEach(() => {
    vi.useRealTimers()
    rmSync(env.tempUserData, { recursive: true, force: true })
  })

  return env
}
