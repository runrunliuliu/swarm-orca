import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  ClaudeUsageDailyAggregate,
  ClaudeUsageLocationBreakdown,
  ClaudeUsagePersistedState,
  ClaudeUsageSession
} from './types'

const { getPathMock } = vi.hoisted(() => ({
  getPathMock: vi.fn(() => '/tmp/orca-test-userdata')
}))

vi.mock('electron', () => ({
  app: {
    getPath: getPathMock
  }
}))

vi.mock('../usage/usage-scan-worker-spawn', () => ({
  scanClaudeUsageFilesViaWorker: vi.fn()
}))

import { ClaudeUsageStore, initClaudeUsagePath } from './store'
import { scanClaudeUsageFilesViaWorker } from '../usage/usage-scan-worker-spawn'

function createBackingStore(): ConstructorParameters<typeof ClaudeUsageStore>[0] {
  return {
    getRepos: () => [],
    getAllWorktreeMeta: () => ({})
  }
}

function createStoreWithState(state: Partial<ClaudeUsagePersistedState>): ClaudeUsageStore {
  const store = new ClaudeUsageStore(createBackingStore())

  ;(store as unknown as { state: ClaudeUsagePersistedState }).state = {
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

type ClaudeTokenOverrides = Partial<
  Pick<
    ClaudeUsageLocationBreakdown,
    | 'turnCount'
    | 'inputTokens'
    | 'outputTokens'
    | 'cacheReadTokens'
    | 'cacheWriteTokens'
    | 'cacheWrite1hTokens'
  >
>

function usageTokens(overrides: ClaudeTokenOverrides = {}) {
  return {
    turnCount: 1,
    inputTokens: 100,
    outputTokens: 20,
    cacheReadTokens: 10,
    cacheWriteTokens: 5,
    cacheWrite1hTokens: 0,
    ...overrides
  }
}

function createDailyAggregate(
  overrides: Partial<ClaudeUsageDailyAggregate> = {}
): ClaudeUsageDailyAggregate {
  return {
    day: '2026-04-09',
    model: 'claude-sonnet-4-6',
    projectKey: 'worktree:repo-1::/workspace/repo-a',
    projectLabel: 'Repo A',
    repoId: 'repo-1',
    worktreeId: 'repo-1::/workspace/repo-a',
    zeroCacheReadTurnCount: 0,
    ...usageTokens(),
    ...overrides
  }
}

/** A single-location session; totals mirror the location row like the scanner's aggregation. */
function createSession(options: {
  sessionId?: string
  firstTimestamp?: string
  lastTimestamp?: string
  model?: string | null
  lastCwd?: string | null
  lastGitBranch?: string | null
  worktreeId?: string | null
  repoId?: string | null
  projectLabel?: string
  tokens?: ClaudeTokenOverrides
}): ClaudeUsageSession {
  const worktreeId =
    options.worktreeId === undefined ? 'repo-1::/workspace/repo-a' : options.worktreeId
  const repoId = options.repoId === undefined ? 'repo-1' : options.repoId
  const projectLabel = options.projectLabel ?? (worktreeId ? 'Repo A' : 'outside/repo')
  const tokens = usageTokens(options.tokens)
  const location: ClaudeUsageLocationBreakdown = {
    locationKey: worktreeId ? `worktree:${worktreeId}` : 'cwd:/outside/repo',
    projectLabel,
    repoId,
    worktreeId,
    ...tokens
  }
  return {
    sessionId: options.sessionId ?? 'session-1',
    firstTimestamp: options.firstTimestamp ?? '2026-04-09T10:00:00.000Z',
    lastTimestamp: options.lastTimestamp ?? '2026-04-09T10:10:00.000Z',
    model: options.model === undefined ? 'claude-sonnet-4-6' : options.model,
    lastCwd: options.lastCwd === undefined ? '/workspace/repo-a' : options.lastCwd,
    lastGitBranch: options.lastGitBranch === undefined ? 'feature/a' : options.lastGitBranch,
    primaryWorktreeId: worktreeId,
    primaryRepoId: repoId,
    totalInputTokens: tokens.inputTokens,
    totalOutputTokens: tokens.outputTokens,
    totalCacheReadTokens: tokens.cacheReadTokens,
    totalCacheWriteTokens: tokens.cacheWriteTokens,
    totalCacheWrite1hTokens: tokens.cacheWrite1hTokens,
    turnCount: tokens.turnCount,
    locationBreakdown: [location]
  }
}

function createWorktreeUsageSession(worktreeId: string) {
  const tokens = {
    turnCount: 1,
    inputTokens: 1000,
    outputTokens: 500,
    cacheReadTokens: 200,
    cacheWriteTokens: 100,
    cacheWrite1hTokens: 0
  }
  return {
    sessionId: 'session-1',
    firstTimestamp: '2026-04-09T15:00:00.000Z',
    lastTimestamp: '2026-04-09T15:05:00.000Z',
    model: 'claude-sonnet-4-6',
    lastCwd: '/workspace/repo-a',
    lastGitBranch: 'feature/a',
    primaryWorktreeId: worktreeId,
    primaryRepoId: 'repo-1',
    totalInputTokens: 1000,
    totalOutputTokens: 500,
    totalCacheReadTokens: 200,
    totalCacheWriteTokens: 100,
    totalCacheWrite1hTokens: 0,
    ...tokens,
    locationBreakdown: [
      {
        locationKey: `worktree:${worktreeId}`,
        projectLabel: 'Repo A',
        repoId: 'repo-1',
        worktreeId,
        ...tokens
      }
    ]
  }
}

describe('ClaudeUsageStore', () => {
  let tempUserData: string

  beforeEach(() => {
    tempUserData = mkdtempSync(join(tmpdir(), 'orca-claude-usage-store-'))
    getPathMock.mockReturnValue(tempUserData)
    initClaudeUsagePath()
    vi.mocked(scanClaudeUsageFilesViaWorker).mockReset()
    vi.mocked(scanClaudeUsageFilesViaWorker).mockResolvedValue({
      processedFiles: [],
      sessions: [],
      dailyAggregates: []
    })
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-04-09T12:00:00.000-04:00'))
  })

  afterEach(() => {
    vi.useRealTimers()
    rmSync(tempUserData, { recursive: true, force: true })
  })

  it('defaults a null legacy opt-in while invalidating the cache', () => {
    writeFileSync(
      join(tempUserData, 'orca-claude-usage.json'),
      JSON.stringify({ schemaVersion: 4, scanState: { enabled: null } })
    )

    const store = new ClaudeUsageStore(createBackingStore())

    expect(store.getScanState().enabled).toBe(false)
  })

  it('reports no data for Orca scope when only non-Orca usage exists', async () => {
    const store = createStoreWithState({
      sessions: [
        createSession({
          worktreeId: null,
          repoId: null,
          lastCwd: '/outside/repo',
          lastGitBranch: 'feature/outside'
        })
      ],
      dailyAggregates: [
        createDailyAggregate({
          projectKey: 'cwd:/outside/repo',
          projectLabel: 'outside/repo',
          repoId: null,
          worktreeId: null
        })
      ]
    })

    const summary = await store.getSummary('orca', '30d')

    expect(summary.hasAnyClaudeData).toBe(false)
    expect(summary.sessions).toBe(0)
    expect(summary.turns).toBe(0)
    expect(summary.zeroCacheReadTurns).toBe(0)
  })

  it('filters sessions by local calendar day instead of raw UTC date prefixes', async () => {
    const store = createStoreWithState({
      sessions: [
        createSession({
          firstTimestamp: '2026-04-03T23:40:00.000-04:00',
          lastTimestamp: '2026-04-03T23:55:00.000-04:00'
        })
      ],
      dailyAggregates: [createDailyAggregate({ day: '2026-04-03' })]
    })

    const recentSessions = await store.getRecentSessions('orca', '7d', 10)

    expect(recentSessions).toHaveLength(1)
    expect(recentSessions[0]?.sessionId).toBe('session-1')
  })

  it('reports zero-cache-read turns from daily aggregates', async () => {
    const store = createStoreWithState({
      dailyAggregates: [createDailyAggregate({ turnCount: 5, zeroCacheReadTurnCount: 2 })]
    })

    const summary = await store.getSummary('orca', '30d')

    expect(summary.turns).toBe(5)
    expect(summary.zeroCacheReadTurns).toBe(2)
  })

  // Rate tables and model-name matching are owned by claude-model-pricing.test.ts; this pins
  // only the store wiring: row fields (including the 1h cache-write share) reach the pricer and
  // per-model breakdown rows carry the same cost the summary sums.
  it('prices daily aggregates into the summary and model breakdown', async () => {
    const store = createStoreWithState({
      dailyAggregates: [
        createDailyAggregate({
          model: 'claude-opus-4-7-20260416',
          inputTokens: 1_000_000,
          outputTokens: 1_000_000,
          cacheReadTokens: 1_000_000,
          cacheWriteTokens: 1_000_000,
          cacheWrite1hTokens: 400_000
        }),
        createDailyAggregate({
          model: 'claude-sonnet-5',
          inputTokens: 1_000_000,
          outputTokens: 1_000_000,
          cacheReadTokens: 1_000_000,
          cacheWriteTokens: 1_000_000
        })
      ]
    })

    const summary = await store.getSummary('orca', '30d')
    const breakdown = await store.getBreakdown('orca', '30d', 'model')

    // Distinct models stay separate rows and the summary is their sum; collapsing the key
    // would keep a single-model test green while the UI model breakdown silently merged them.
    expect(breakdown).toHaveLength(2)
    expect(
      breakdown.find((row) => row.key === 'claude-opus-4-7-20260416')?.estimatedCostUsd
    ).toBeCloseTo(38.25)
    expect(breakdown.find((row) => row.key === 'claude-sonnet-5')?.estimatedCostUsd).toBeCloseTo(
      14.7
    )
    expect(summary.estimatedCostUsd).toBeCloseTo(38.25 + 14.7)
  })

  it('returns automation usage for a single matching worktree session', async () => {
    const worktreeId = 'repo-1::/workspace/repo-a'
    const completedAt = Date.parse('2026-04-09T15:06:00.000Z')
    const store = createStoreWithState({
      scanState: {
        enabled: true,
        lastScanStartedAt: 1,
        lastScanCompletedAt: 2,
        lastScanError: null
      },
      sessions: [createWorktreeUsageSession(worktreeId)]
    })
    const refreshMock = vi.fn().mockResolvedValue({
      enabled: true,
      isScanning: false,
      lastScanStartedAt: 1,
      lastScanCompletedAt: 2,
      lastScanError: null,
      hasAnyClaudeData: true
    })
    ;(store as unknown as { refresh: typeof store.refresh }).refresh = refreshMock
    const request = {
      worktreeId,
      terminalSessionId: 'tab-1',
      startedAt: completedAt - 7 * 60_000,
      completedAt
    }

    const usage = await store.getAutomationRunUsage(request)

    expect(usage.status).toBe('known')
    expect(usage.providerSessionId).toBe('session-1')
    expect(usage.totalTokens).toBe(1800)
    expect(usage.estimatedCostUsd).toBeCloseTo(0.010935)
    expect(refreshMock).toHaveBeenCalledWith(true)

    ;(
      store as unknown as { state: ClaudeUsagePersistedState }
    ).state.scanState.lastScanCompletedAt = completedAt + 1000
    refreshMock.mockClear()
    await store.getAutomationRunUsage(request)

    expect(refreshMock).toHaveBeenCalledWith(false)
  })

  it('forces one scan per run and stops re-forcing after a failed attempt', async () => {
    const completedAt = Date.parse('2026-04-09T15:06:00.000Z')
    const scanError = 'EMFILE: too many open files'
    const failedScanState = (lastScanStartedAt: number) => ({
      enabled: true,
      lastScanStartedAt,
      lastScanCompletedAt: completedAt - 60_000,
      lastScanError: scanError
    })
    const scanStateResult = {
      enabled: true,
      isScanning: false,
      lastScanStartedAt: completedAt - 60_000,
      lastScanCompletedAt: completedAt - 60_000,
      lastScanError: scanError,
      hasAnyClaudeData: false
    }
    const request = {
      worktreeId: 'repo-1::/workspace/repo-a',
      terminalSessionId: 'tab-1',
      startedAt: completedAt - 120_000,
      completedAt
    }

    const beforeAttempt = createStoreWithState({
      scanState: failedScanState(completedAt - 60_000)
    })
    const beforeRefresh = vi.spyOn(beforeAttempt, 'refresh').mockResolvedValue(scanStateResult)
    await beforeAttempt.getAutomationRunUsage(request)

    expect(beforeRefresh).toHaveBeenCalledWith(true)

    // That forced scan failed: it recorded an attempt but no completion. Later
    // lookups must not keep forcing a full rescan of all Claude history.
    const afterAttempt = createStoreWithState({ scanState: failedScanState(completedAt + 1000) })
    const afterRefresh = vi.spyOn(afterAttempt, 'refresh').mockResolvedValue(scanStateResult)
    const usage = await afterAttempt.getAutomationRunUsage(request)

    expect(afterRefresh).toHaveBeenCalledWith(false)
    expect(usage.unavailableReason).toBe('scan_failed')
  })

  it('adapts Claude scans to pretty-printed cache persistence', async () => {
    const store = createStoreWithState({
      schemaVersion: 5,
      scanState: {
        enabled: true,
        lastScanStartedAt: null,
        lastScanCompletedAt: null,
        lastScanError: null
      }
    })

    await store.refresh(true)

    expect(scanClaudeUsageFilesViaWorker).toHaveBeenCalledWith([], [])
    expect(readFileSync(join(tempUserData, 'orca-claude-usage.json'), 'utf-8')).toContain('\n')
  })

  it('joins a scan that is already in flight when the run finished before it started', async () => {
    const worktreeId = 'repo-1::/workspace/repo-a'
    const store = createStoreWithState({
      scanState: {
        enabled: true,
        lastScanStartedAt: null,
        lastScanCompletedAt: null,
        lastScanError: null
      }
    })
    // Prime the worktree fingerprint so an unforced refresh can return early.
    vi.mocked(scanClaudeUsageFilesViaWorker).mockResolvedValue({
      processedFiles: [],
      sessions: [],
      dailyAggregates: []
    })
    await store.refresh(true)

    const completedAt = Date.now() + 10_000
    vi.setSystemTime(new Date(completedAt + 1_000))

    let startScan = () => {}
    let finishScan = () => {}
    const scanStarted = new Promise<void>((resolve) => {
      startScan = resolve
    })
    const scanFinished = new Promise<void>((resolve) => {
      finishScan = resolve
    })
    vi.mocked(scanClaudeUsageFilesViaWorker).mockImplementationOnce(async () => {
      startScan()
      await scanFinished
      return {
        processedFiles: [],
        sessions: [createWorktreeUsageSession(worktreeId)],
        dailyAggregates: []
      }
    })

    const inFlight = store.refresh(true)
    await scanStarted

    const usage = store.getAutomationRunUsage({
      worktreeId,
      terminalSessionId: 'session-1',
      startedAt: completedAt - 60_000,
      completedAt
    })
    finishScan()
    await inFlight

    // The in-flight scan's start time is not a finished attempt, so the lookup
    // forces and rides that scan instead of reading a pre-run cache.
    expect((await usage).status).toBe('known')
    expect((await usage).providerSessionId).toBe('session-1')
  })
})
