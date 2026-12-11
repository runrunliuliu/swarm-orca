import { describe, expect, it, vi } from 'vitest'
import {
  createDailyAggregate,
  createStoreWithState,
  createUsageSession,
  setupCodexUsageStoreEnv,
  usageTokenCounts
} from './store-test-harness'

const { getPathMock } = vi.hoisted(() => ({
  getPathMock: vi.fn(() => '/tmp/orca-test-userdata')
}))

vi.mock('electron', () => ({
  app: {
    getPath: getPathMock
  }
}))

vi.mock('../usage/usage-scan-worker-spawn', () => ({
  scanCodexUsageFilesViaWorker: vi.fn()
}))

const WORKTREE_LOCATION = 'worktree:repo-1::/workspace/repo'
const OUTSIDE_LOCATION = 'cwd:/outside/repo'

describe('CodexUsageStore', () => {
  setupCodexUsageStoreEnv(getPathMock)

  it('reports no data for Orca scope when only non-Orca Codex usage exists', async () => {
    const store = createStoreWithState({
      sessions: [
        createUsageSession({
          primaryModel: 'gpt-5',
          primaryProjectLabel: 'outside/repo',
          locations: [
            {
              locationKey: OUTSIDE_LOCATION,
              projectLabel: 'outside/repo',
              repoId: null,
              worktreeId: null
            }
          ],
          models: [{ modelKey: 'gpt-5' }],
          locationModels: [{ locationKey: OUTSIDE_LOCATION, modelKey: 'gpt-5' }]
        })
      ],
      dailyAggregates: [
        createDailyAggregate({
          projectKey: OUTSIDE_LOCATION,
          projectLabel: 'outside/repo',
          repoId: null,
          worktreeId: null
        })
      ]
    })

    const summary = await store.getSummary('orca', '30d')

    expect(summary.hasAnyCodexData).toBe(false)
    expect(summary.sessions).toBe(0)
    expect(summary.events).toBe(0)
  })

  it('counts mixed-model sessions once for each real model row in the breakdown', async () => {
    const store = createStoreWithState({
      sessions: [
        createUsageSession({
          hasMixedModels: true,
          locations: [
            {
              locationKey: WORKTREE_LOCATION,
              projectLabel: 'Repo',
              repoId: 'repo-1',
              worktreeId: 'repo-1::/workspace/repo',
              tokens: usageTokenCounts({
                eventCount: 2,
                inputTokens: 300,
                cachedInputTokens: 100,
                outputTokens: 90,
                reasoningOutputTokens: 10,
                totalTokens: 390
              })
            }
          ],
          models: [
            {
              modelKey: 'gpt-5',
              tokens: usageTokenCounts({
                inputTokens: 100,
                cachedInputTokens: 20,
                outputTokens: 30,
                reasoningOutputTokens: 5,
                totalTokens: 130
              })
            },
            {
              modelKey: 'gpt-5.2-codex',
              tokens: usageTokenCounts({
                inputTokens: 200,
                cachedInputTokens: 80,
                outputTokens: 60,
                reasoningOutputTokens: 5,
                totalTokens: 260
              })
            }
          ],
          locationModels: [
            {
              locationKey: WORKTREE_LOCATION,
              modelKey: 'gpt-5'
            },
            {
              locationKey: WORKTREE_LOCATION,
              modelKey: 'gpt-5.2-codex'
            }
          ]
        })
      ],
      dailyAggregates: [
        createDailyAggregate({
          model: 'gpt-5',
          ...usageTokenCounts({
            inputTokens: 100,
            cachedInputTokens: 20,
            outputTokens: 30,
            reasoningOutputTokens: 5,
            totalTokens: 130
          })
        }),
        createDailyAggregate({
          model: 'gpt-5.2-codex',
          ...usageTokenCounts({
            inputTokens: 200,
            cachedInputTokens: 80,
            outputTokens: 60,
            reasoningOutputTokens: 5,
            totalTokens: 260
          })
        })
      ]
    })

    const breakdown = await store.getBreakdown('orca', '30d', 'model')

    expect(breakdown.find((row) => row.key === 'gpt-5')?.sessions).toBe(1)
    expect(breakdown.find((row) => row.key === 'gpt-5.2-codex')?.sessions).toBe(1)
  })

  it('uses only Orca-scoped models when projecting mixed-scope sessions', async () => {
    const store = createStoreWithState({
      sessions: [
        createUsageSession({
          primaryProjectLabel: 'Multiple locations',
          locations: [
            {
              locationKey: WORKTREE_LOCATION,
              projectLabel: 'Repo',
              repoId: 'repo-1',
              worktreeId: 'repo-1::/workspace/repo',
              tokens: usageTokenCounts({
                eventCount: 1,
                inputTokens: 100,
                cachedInputTokens: 20,
                outputTokens: 30,
                reasoningOutputTokens: 5,
                totalTokens: 130
              })
            },
            {
              locationKey: OUTSIDE_LOCATION,
              projectLabel: 'outside/repo',
              repoId: null,
              worktreeId: null,
              tokens: usageTokenCounts({
                eventCount: 1,
                inputTokens: 200,
                cachedInputTokens: 40,
                outputTokens: 60,
                reasoningOutputTokens: 5,
                totalTokens: 260
              })
            }
          ],
          models: [
            {
              modelKey: 'gpt-5',
              tokens: usageTokenCounts({
                inputTokens: 100,
                cachedInputTokens: 20,
                outputTokens: 30,
                reasoningOutputTokens: 5,
                totalTokens: 130
              })
            },
            {
              modelKey: 'gpt-5.2-codex',
              tokens: usageTokenCounts({
                inputTokens: 200,
                cachedInputTokens: 40,
                outputTokens: 60,
                reasoningOutputTokens: 5,
                totalTokens: 260
              })
            }
          ],
          locationModels: [
            {
              locationKey: WORKTREE_LOCATION,
              modelKey: 'gpt-5'
            },
            {
              locationKey: OUTSIDE_LOCATION,
              modelKey: 'gpt-5.2-codex'
            }
          ]
        })
      ],
      dailyAggregates: [
        createDailyAggregate({
          model: 'gpt-5',
          ...usageTokenCounts({
            inputTokens: 100,
            cachedInputTokens: 20,
            outputTokens: 30,
            reasoningOutputTokens: 5,
            totalTokens: 130
          })
        }),
        createDailyAggregate({
          model: 'gpt-5.2-codex',
          projectKey: OUTSIDE_LOCATION,
          projectLabel: 'outside/repo',
          repoId: null,
          worktreeId: null,
          ...usageTokenCounts({
            inputTokens: 200,
            cachedInputTokens: 40,
            outputTokens: 60,
            reasoningOutputTokens: 5,
            totalTokens: 260
          })
        })
      ]
    })

    const breakdown = await store.getBreakdown('orca', '30d', 'model')
    const recentSessions = await store.getRecentSessions('orca', '30d', 10)

    expect(breakdown.find((row) => row.key === 'gpt-5')?.sessions).toBe(1)
    expect(breakdown.find((row) => row.key === 'gpt-5.2-codex')).toBeUndefined()
    expect(recentSessions[0]?.projectLabel).toBe('Repo')
    expect(recentSessions[0]?.model).toBe('gpt-5')
  })
})
