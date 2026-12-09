/**
 * The summary's money figure covers only the rows the CLI priced, so a consumer that shows it
 * (the overview, the workbench spend) has to be able to tell a fully priced history from a
 * partly priced one — otherwise an estimated cost silently under-reports the scope.
 */
import { expect, it } from 'vitest'
import type { OpenCodeUsageDailyAggregate } from './types'
import { buildOpenCodeUsageSummary } from './snapshot-rollups'

function dailyRow(overrides: Partial<OpenCodeUsageDailyAggregate>): OpenCodeUsageDailyAggregate {
  return {
    day: '2026-09-18',
    model: 'fixture/model',
    projectKey: 'project',
    projectLabel: 'project',
    repoId: null,
    worktreeId: 'worktree-1',
    eventCount: 1,
    inputTokens: 1_000,
    cachedInputTokens: 0,
    outputTokens: 100,
    reasoningOutputTokens: 0,
    totalTokens: 1_100,
    estimatedCostUsd: 0.5,
    unpricedEventCount: 0,
    ...overrides
  }
}

it('flags a partly priced history and leaves a fully priced one alone', () => {
  const summary = (rows: OpenCodeUsageDailyAggregate[]) =>
    buildOpenCodeUsageSummary('all', 'all', rows, [])

  // One bucket can hold both: the events fold together when the day, model and project match, so
  // the amount alone cannot say whether it covers everything.
  const mixedBucket = summary([dailyRow({ unpricedEventCount: 2 })])
  expect(mixedBucket.estimatedCostUsd).toBeCloseTo(0.5)
  expect(mixedBucket.hasUnpricedModels).toBe(true)

  expect(summary([dailyRow({})]).hasUnpricedModels).toBe(false)
})
