import { describe, expect, it } from 'vitest'
import { normalizeModelForPricing } from './codex-model-pricing'
import { estimateCostUsd, type CodexBillableTokens } from './codex-usage-cost-estimate'

function tokens(
  inputTokens: number,
  cachedInputTokens: number,
  outputTokens: number
): CodexBillableTokens {
  return {
    inputTokens,
    cachedInputTokens,
    outputTokens,
    longContextInputTokens: 0,
    longContextCachedInputTokens: 0,
    longContextOutputTokens: 0
  }
}

// 2M input (1M cached) + 1M output per model — the bundle the store-level tests used.
const LARGE = tokens(2_000_000, 1_000_000, 1_000_000)
// 100k input (50k cached) + 25k output — small enough that tier suffixes stay readable.
const SMALL = tokens(100_000, 50_000, 25_000)

describe('normalizeModelForPricing', () => {
  it.each([
    ['gpt-5.6-terra-high', 'gpt-5.6-terra'],
    ['gpt-5.6-luna(medium)', 'gpt-5.6-luna'],
    ['gpt-5.6-luna(max)', 'gpt-5.6-luna'],
    ['gpt-5.6-sol(xhigh)', 'gpt-5.6-sol'],
    ['gpt-6-astra-high', 'gpt-6-astra'],
    ['gpt-6-astra-2026-09-01', 'gpt-6-astra'],
    ['gpt-6-sol-high', 'gpt-6-sol'],
    ['gpt-6-sol(ultra)', 'gpt-6-sol'],
    ['gpt-6-luna(low)', 'gpt-6-luna'],
    ['gpt-5.4-mini-high', 'gpt-5.4-mini'],
    ['gpt-5.3-codex-spark-xhigh', 'gpt-5.3-codex-spark'],
    ['GPT-5.6-SOL', 'gpt-5.6-sol'],
    // The bare alias routes to Sol; a prefix match would swallow the tier IDs.
    ['gpt-5.6', 'gpt-5.6-sol'],
    ['gpt-5-codex', 'gpt-5'],
    ['gpt-5.1-codex-max', 'gpt-5.1-codex-max']
  ])('normalizes %s to %s', (model, expected) => {
    expect(normalizeModelForPricing(model)).toBe(expected)
  })

  it.each([
    [null],
    [''],
    ['gpt-7-unreleased'],
    // A parenthesized suffix that is not a reasoning tier rejects the whole ID.
    ['gpt-5.6-sol(beta)']
  ])('returns null for %s', (model) => {
    expect(normalizeModelForPricing(model)).toBeNull()
  })
})

describe('estimateCostUsd model rates', () => {
  it.each([
    // [model id as recorded, billable tokens, expected USD]
    ['gpt-5.2-codex', LARGE, 15.925],
    ['gpt-5.3-codex', LARGE, 15.925],
    ['gpt-5.3-codex-spark', LARGE, 15.925],
    ['gpt-5.4', LARGE, 17.75],
    ['gpt-5.6-sol', LARGE, 24.4],
    ['gpt-5.6-terra', LARGE, 14.2],
    ['gpt-5.6-luna', LARGE, 1.42],
    ['gpt-6-astra', LARGE, 61],
    ['gpt-6-sol', LARGE, 12.2],
    ['gpt-6-luna', LARGE, 0.61],
    ['gpt-5.1-codex-max', LARGE, 11.375],
    ['gpt-5', LARGE, 11.375],
    // Suffixed and alias IDs price through normalization, not a second lookup.
    ['gpt-5.6-terra-high', SMALL, 0.41],
    ['gpt-5.6-luna(medium)', SMALL, 0.041],
    ['gpt-5.6-luna(max)', SMALL, 0.041],
    ['gpt-6-sol(ultra)', SMALL, 0.36],
    ['gpt-6-sol-high', SMALL, 0.36],
    ['gpt-6-astra-high', SMALL, 1.8],
    ['gpt-6-astra-2026-09-01', SMALL, 1.8],
    ['gpt-6-luna(low)', SMALL, 0.018],
    ['gpt-5.6-sol(xhigh)', SMALL, 0.72],
    ['gpt-5.6', SMALL, 0.72],
    ['gpt-5.2-pro', SMALL, 6.3],
    ['gpt-5.4-mini-high', SMALL, 0.15375]
  ])('prices %s at its published rates', (model, billable, expected) => {
    expect(estimateCostUsd(model, billable)).toBeCloseTo(expected, 6)
  })

  it('clamps cached input at the input total instead of billing it twice', () => {
    // cached > input: the excess cache reads are dropped, not billed on top.
    expect(estimateCostUsd('gpt-5', tokens(100, 400, 0))).toBeCloseTo(
      estimateCostUsd('gpt-5', tokens(100, 100, 0))!,
      9
    )
  })
})
