import { describe, expect, it } from 'vitest'
import {
  readPiSoftBudgetUsage,
  readTokenSoftBudgetUsage,
  type PiUsageCacheReader
} from './pi-soft-budget'
import type { PiUsageDailyAggregate } from '../pi-usage/pi-usage-provider'

const NOW = new Date('2026-12-11T12:00:00Z').getTime()

function makeRow(overrides: Partial<PiUsageDailyAggregate> = {}): PiUsageDailyAggregate {
  return {
    day: '2026-12-11',
    model: 'deepseek-reasoner',
    projectKey: 'proj',
    projectLabel: 'proj',
    repoId: null,
    worktreeId: null,
    eventCount: 5,
    inputTokens: 1000,
    cachedInputTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 500,
    reasoningOutputTokens: 0,
    totalTokens: 1500,
    costUsd: 2.5,
    providerPricedTurns: 5,
    estimatedPricedTurns: 0,
    unpricedTurns: 0,
    ...overrides
  }
}

function makeReader(
  rows: PiUsageDailyAggregate[],
  scanOverrides: Partial<ReturnType<PiUsageCacheReader['getScanState']>> = {}
): PiUsageCacheReader {
  return {
    getScanState: () => ({
      enabled: true,
      lastScanCompletedAt: NOW - 10_000,
      lastScanError: null,
      hasAnyPiData: rows.length > 0,
      ...scanOverrides
    }),
    getCachedDailyAggregates: () => rows
  }
}

describe('pi-soft-budget', () => {
  it('returns null (never 0) when pi usage store is unavailable or disabled', () => {
    const budget = { window: 'daily' as const, usageProvider: 'pi' as const, maxCostUsd: 5 }
    expect(readPiSoftBudgetUsage(budget, null, NOW)).toMatchObject({
      usedPercent: null,
      costSource: null
    })
    expect(
      readPiSoftBudgetUsage(budget, makeReader([makeRow()], { enabled: false }), NOW)
    ).toMatchObject({
      usedPercent: null,
      costSource: null
    })
  })

  it('computes daily cost percentage filtered by modelFilter and preserves costSource', () => {
    const reader = makeReader([
      makeRow({ day: '2026-12-11', model: 'deepseek-reasoner', costUsd: 2.5 }),
      makeRow({ day: '2026-12-11', model: 'claude-sonnet', costUsd: 9 }),
      makeRow({ day: '2026-12-01', model: 'deepseek-reasoner', costUsd: 4 })
    ])

    const reading = readPiSoftBudgetUsage(
      { window: 'daily', usageProvider: 'pi', modelFilter: 'deepseek', maxCostUsd: 5 },
      reader,
      NOW
    )
    expect(reading).toMatchObject({ usedPercent: 50, costSource: 'provider' })
  })

  it('returns null usedPercent when matching turns exist but all are unpriced', () => {
    const reader = makeReader([
      makeRow({
        day: '2026-12-11',
        model: 'deepseek-reasoner',
        costUsd: 0,
        providerPricedTurns: 0,
        estimatedPricedTurns: 0,
        unpricedTurns: 4
      })
    ])

    const reading = readPiSoftBudgetUsage(
      { window: 'daily', usageProvider: 'pi', modelFilter: 'deepseek', maxCostUsd: 5 },
      reader,
      NOW
    )
    expect(reading).toMatchObject({ usedPercent: null, costSource: 'unknown' })
  })

  it('returns null instead of 0% when last scan predates the active window or $0 priced turns mix with unpriced turns', () => {
    const staleScanReader = makeReader([makeRow({ day: '2026-12-01' })], {
      lastScanCompletedAt: new Date('2026-12-09T12:00:00Z').getTime()
    })
    expect(
      readPiSoftBudgetUsage(
        { window: 'weekly', usageProvider: 'pi', maxCostUsd: 5 },
        staleScanReader,
        NOW
      )
    ).toMatchObject({ usedPercent: null, costSource: null })

    const failedScanReader = makeReader([makeRow({ day: '2026-12-01' })], {
      lastScanCompletedAt: NOW - 1_000,
      lastScanError: 'partial read failure'
    })
    expect(
      readPiSoftBudgetUsage(
        { window: 'daily', usageProvider: 'pi', maxCostUsd: 5 },
        failedScanReader,
        NOW
      )
    ).toMatchObject({ usedPercent: null, costSource: null })

    const mixedZeroReader = makeReader([
      makeRow({
        day: '2026-12-11',
        costUsd: 0,
        providerPricedTurns: 1,
        estimatedPricedTurns: 0,
        unpricedTurns: 2
      })
    ])
    expect(
      readPiSoftBudgetUsage(
        { window: 'daily', usageProvider: 'pi', maxCostUsd: 5 },
        mixedZeroReader,
        NOW
      )
    ).toMatchObject({ usedPercent: null, costSource: 'mixed' })
  })

  it('computes token-based soft budget for devin and codebuddy and returns null when scan is missing', () => {
    const reader = {
      getScanState: () => ({
        enabled: true,
        lastScanCompletedAt: NOW - 1_000,
        lastScanError: null,
        hasAnyData: true
      }),
      getCachedDailyAggregates: () => [
        { day: '2026-12-11', model: 'swe-2-flash', eventCount: 3, totalTokens: 250_000 },
        { day: '2026-12-10', model: 'swe-2-flash', eventCount: 2, totalTokens: 250_000 }
      ]
    }
    expect(
      readTokenSoftBudgetUsage(
        { window: 'monthly', usageProvider: 'devin', maxTokens: 1_000_000 },
        reader,
        NOW
      )
    ).toMatchObject({ usedPercent: 50, costSource: null })
    expect(
      readTokenSoftBudgetUsage(
        { window: 'monthly', usageProvider: 'codebuddy', maxTokens: 1_000_000 },
        null,
        NOW
      )
    ).toMatchObject({ usedPercent: null, costSource: null })
  })
})

describe('pi-soft-budget providerFilter (issue #290)', () => {
  const budget = {
    window: 'daily' as const,
    usageProvider: 'pi' as const,
    modelFilter: 'model-x',
    providerFilter: 'provider-a',
    maxTokens: 1000
  }

  it('counts only the matching provider and never guesses unattributed rows in', () => {
    const reader = makeReader([
      makeRow({ model: 'model-x', provider: 'provider-a', totalTokens: 400, eventCount: 2 }),
      makeRow({ model: 'model-x', provider: 'provider-b', totalTokens: 600, eventCount: 3 }),
      makeRow({ model: 'model-x', provider: null, totalTokens: 100, eventCount: 1 })
    ])
    expect(readPiSoftBudgetUsage(budget, reader, NOW)).toMatchObject({
      usedPercent: 40,
      costSource: 'provider'
    })
  })

  it('matches the model exactly under providerFilter — model-x-plus stays out', () => {
    const reader = makeReader([
      makeRow({ model: 'model-x', provider: 'provider-a', totalTokens: 400, eventCount: 2 }),
      makeRow({ model: 'model-x-plus', provider: 'provider-a', totalTokens: 600, eventCount: 3 })
    ])
    expect(readPiSoftBudgetUsage(budget, reader, NOW)).toMatchObject({
      usedPercent: 40,
      costSource: 'provider'
    })
  })

  it('reports unknown, not 0%, when only unattributed usage matches', () => {
    const reader = makeReader([
      makeRow({ model: 'model-x', provider: null, totalTokens: 50, eventCount: 1 })
    ])
    expect(readPiSoftBudgetUsage(budget, reader, NOW)).toMatchObject({
      usedPercent: null,
      costSource: 'unknown'
    })
    const otherProvider = makeReader([
      makeRow({ model: 'model-x', provider: 'provider-b', totalTokens: 600, eventCount: 3 })
    ])
    // Usage proven to belong to another provider is a real zero for this pool.
    expect(readPiSoftBudgetUsage(budget, otherProvider, NOW)).toMatchObject({
      usedPercent: 0,
      costSource: 'unknown'
    })
  })

  it('keeps the legacy bare-filter substring behavior for old configs', () => {
    const reader = makeReader([
      makeRow({ model: 'model-x', provider: 'provider-a', totalTokens: 400 }),
      makeRow({ model: 'model-x', provider: 'provider-b', totalTokens: 600 }),
      makeRow({ model: 'other', provider: 'provider-a', totalTokens: 999 })
    ])
    expect(
      readPiSoftBudgetUsage(
        { window: 'daily', usageProvider: 'pi', modelFilter: 'model-x', maxTokens: 1000 },
        reader,
        NOW
      )
    ).toMatchObject({ usedPercent: 100, costSource: 'provider' })
    // A `/` inside modelFilter is literal text, not a provider split.
    expect(
      readPiSoftBudgetUsage(
        {
          window: 'daily',
          usageProvider: 'pi',
          modelFilter: 'provider-a/model-x',
          maxTokens: 1000
        },
        reader,
        NOW
      )
    ).toMatchObject({ usedPercent: 0, costSource: 'unknown' })
  })
})

describe('pi-soft-budget cross-midnight zero-usage and reader failures (issue #377)', () => {
  const AFTER_MIDNIGHT = new Date(2026, 11, 20, 0, 1, 0).getTime()

  it('returns 0% with fresh scan when daily window has no records after midnight (yesterday rows or empty array)', () => {
    const yesterdayOnlyPi = makeReader([makeRow({ day: '2026-12-19', costUsd: 3.5 })], {
      lastScanCompletedAt: AFTER_MIDNIGHT
    })
    expect(
      readPiSoftBudgetUsage(
        { window: 'daily', usageProvider: 'pi', maxCostUsd: 5 },
        yesterdayOnlyPi,
        AFTER_MIDNIGHT
      )
    ).toMatchObject({ usedPercent: 0, scanFreshness: 'fresh' })

    const emptyPi = makeReader([], {
      lastScanCompletedAt: AFTER_MIDNIGHT,
      hasAnyPiData: false
    })
    expect(
      readPiSoftBudgetUsage(
        { window: 'daily', usageProvider: 'pi', maxCostUsd: 5 },
        emptyPi,
        AFTER_MIDNIGHT
      )
    ).toMatchObject({ usedPercent: 0, scanFreshness: 'fresh' })

    const emptyTokenReader = {
      getScanState: () => ({
        enabled: true,
        lastScanCompletedAt: AFTER_MIDNIGHT,
        lastScanError: null,
        hasAnyData: false
      }),
      getCachedDailyAggregates: () => []
    }
    expect(
      readTokenSoftBudgetUsage(
        { window: 'daily', usageProvider: 'devin', maxTokens: 1_000_000 },
        emptyTokenReader,
        AFTER_MIDNIGHT
      )
    ).toMatchObject({ usedPercent: 0, costSource: null, scanFreshness: 'fresh' })

    const yesterdayOnlyTokenReader = {
      getScanState: () => ({
        enabled: true,
        lastScanCompletedAt: AFTER_MIDNIGHT,
        lastScanError: null,
        hasAnyData: true
      }),
      getCachedDailyAggregates: () => [
        { day: '2026-12-19', model: 'swe-2-flash', eventCount: 4, totalTokens: 400_000 }
      ]
    }
    expect(
      readTokenSoftBudgetUsage(
        { window: 'daily', usageProvider: 'codebuddy', maxTokens: 1_000_000 },
        yesterdayOnlyTokenReader,
        AFTER_MIDNIGHT
      )
    ).toMatchObject({ usedPercent: 0, costSource: null, scanFreshness: 'fresh' })
  })

  it('fails closed with null usedPercent when the usage reader throws', () => {
    const throwingPiReader: PiUsageCacheReader = {
      getScanState: () => {
        throw new Error('corrupt usage cache')
      },
      getCachedDailyAggregates: () => []
    }
    expect(
      readPiSoftBudgetUsage(
        { window: 'daily', usageProvider: 'pi', maxCostUsd: 5 },
        throwingPiReader,
        AFTER_MIDNIGHT
      )
    ).toEqual({ usedPercent: null, costSource: null, scanFreshness: 'unverified' })

    const throwingTokenReader = {
      getScanState: () => ({
        enabled: true,
        lastScanCompletedAt: AFTER_MIDNIGHT,
        lastScanError: null,
        hasAnyData: false
      }),
      getCachedDailyAggregates: () => {
        throw new Error('sqlite busy')
      }
    }
    expect(
      readTokenSoftBudgetUsage(
        { window: 'daily', usageProvider: 'devin', maxTokens: 1_000_000 },
        throwingTokenReader,
        AFTER_MIDNIGHT
      )
    ).toEqual({ usedPercent: null, costSource: null, scanFreshness: 'unverified' })
  })
})
