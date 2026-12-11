import { describe, expect, it, vi } from 'vitest'
import {
  createDailyAggregate,
  createStoreWithState,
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

// Per-model rates and name normalization are owned by codex-model-pricing.test.ts;
// these cases pin what only the store layer can break: aggregation into the summary,
// per-model breakdown rows, and the unpriced-model flag.
describe('CodexUsageStore', () => {
  setupCodexUsageStoreEnv(getPathMock)

  it('sums per-model costs into the summary and exposes them per breakdown row', async () => {
    const store = createStoreWithState({
      dailyAggregates: [
        createDailyAggregate({ model: 'gpt-5.2-codex' }),
        createDailyAggregate({ model: 'gpt-5.6-sol' })
      ]
    })

    const summary = await store.getSummary('orca', '30d')
    const breakdown = await store.getBreakdown('orca', '30d', 'model')

    // Default 1000/400/250 bundle: uncached input bills full rate, cached bills cache rate.
    expect(summary.estimatedCostUsd).toBeCloseTo(0.00462 + 0.00756, 6)
    expect(breakdown.find((row) => row.key === 'gpt-5.2-codex')?.estimatedCostUsd).toBeCloseTo(
      0.00462,
      6
    )
    expect(breakdown.find((row) => row.key === 'gpt-5.6-sol')?.estimatedCostUsd).toBeCloseTo(
      0.00756,
      6
    )
  })

  it('flags a named model with no pricing entry so its missing tokens are declared', async () => {
    const unpricedTokens = usageTokenCounts({
      inputTokens: 5_000_000,
      cachedInputTokens: 0,
      outputTokens: 5_000_000,
      reasoningOutputTokens: 0,
      totalTokens: 10_000_000
    })
    const store = createStoreWithState({
      dailyAggregates: [
        createDailyAggregate({ model: 'gpt-5' }),
        createDailyAggregate({ model: 'gpt-7-unreleased', ...unpricedTokens })
      ]
    })

    const summary = await store.getSummary('orca', '30d')

    expect(summary.hasUnpricedModels).toBe(true)
    // The unpriced row's ten million tokens are absent from the total it sits beside.
    expect(summary.estimatedCostUsd).toBeCloseTo(0.0033, 6)
  })

  it('keeps the unpriced flag off for priced rows and for rows with no model name', async () => {
    const store = createStoreWithState({
      dailyAggregates: [
        createDailyAggregate({ model: 'gpt-6-astra' }),
        createDailyAggregate({
          model: null,
          ...usageTokenCounts({
            hasInferredPricing: true,
            inputTokens: 1000,
            cachedInputTokens: 0,
            outputTokens: 500,
            reasoningOutputTokens: 0,
            totalTokens: 1500
          })
        })
      ]
    })

    const summary = await store.getSummary('orca', '30d')

    expect(summary.hasUnpricedModels).toBe(false)
  })

  it('keeps cached input out of the full-price input bucket for GPT-5.6 Sol totals', async () => {
    const store = createStoreWithState({
      dailyAggregates: [
        createDailyAggregate({
          model: 'gpt-5.6-sol',
          ...usageTokenCounts({
            inputTokens: 491_053_514,
            cachedInputTokens: 459_283_584,
            outputTokens: 1_944_952,
            reasoningOutputTokens: 551_764,
            totalTokens: 492_998_466
          })
        })
      ]
    })

    const summary = await store.getSummary('orca', '30d')

    expect(summary.estimatedCostUsd).toBeCloseTo(349.6921936, 4)
  })
})
