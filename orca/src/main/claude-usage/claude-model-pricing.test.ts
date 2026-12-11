import { describe, expect, it } from 'vitest'
import { estimateCostUsd } from './claude-model-pricing'

describe('model pricing name matching', () => {
  it.each([
    [' ANTHROPIC/claude-opus-4.1-thinking ', 15],
    ['claude-opus-4.10', 5],
    ['claude-opus-4-20250514', 15],
    ['claude-opus-4.20250514', 15],
    ['claude.opus.4.9', null],
    ['claude-opus-4.9', 5],
    ['claude-sonnet-50', null],
    ['claude-sonnet-5-thinking', 2],
    ['claude-sonnet-5-opus-5', 5],
    ['claude-opus-5-5', 4],
    ['claude-opus-5.5[1m]', 4],
    ['claude-opus-5-50', 5],
    ['claude-fable-5-1', 10],
    ['claude-opus-5-5-thinking', 4],
    ['claude-3.5-sonnet-20241022', 3]
  ])('preserves version boundaries and match priority for %s', (model, inputPrice) => {
    expect(estimateCostUsd(model, 1_000_000, 0, 0, 0)).toBe(inputPrice)
  })
})

describe('point-release rates that differ from their major', () => {
  it('bills Opus 5.5 below Opus 5 across every bucket', () => {
    expect(estimateCostUsd('claude-opus-5-5', 1_000_000, 1_000_000, 1_000_000, 0)).toBeCloseTo(24.2)
    expect(estimateCostUsd('claude-opus-5-5', 0, 0, 0, 1_000_000, 400_000)).toBeCloseTo(6.2)
  })

  it('bills Fable 5.1 cache reads at a quarter of Fable 5', () => {
    expect(estimateCostUsd('claude-fable-5-1', 0, 0, 1_000_000, 0)).toBeCloseTo(0.25)
    expect(estimateCostUsd('claude-fable-5', 0, 0, 1_000_000, 0)).toBeCloseTo(1)
    expect(estimateCostUsd('claude-fable-5-1m', 0, 0, 1_000_000, 0)).toBeCloseTo(1)
  })
})

describe('estimateCostUsd cache-write TTL rates', () => {
  it('bills 5-minute cache writes at 1.25x base input', () => {
    expect(estimateCostUsd('claude-opus-5', 0, 0, 0, 1_000_000, 0)).toBeCloseTo(6.25)
  })

  it('keeps the legacy five-argument call billing every write at the 5-minute rate', () => {
    expect(estimateCostUsd('claude-opus-5', 0, 0, 0, 1_000_000)).toBeCloseTo(6.25)
  })

  it('bills 1-hour cache writes at 2x base input', () => {
    expect(estimateCostUsd('claude-opus-5', 0, 0, 0, 1_000_000, 1_000_000)).toBeCloseTo(10)
  })

  it('splits a mixed write bucket without double-billing the 1-hour share', () => {
    expect(estimateCostUsd('claude-opus-5', 0, 0, 0, 1_000_000, 400_000)).toBeCloseTo(7.75)
  })

  it('clamps a 1-hour count that exceeds the reported write total', () => {
    expect(estimateCostUsd('claude-opus-5', 0, 0, 0, 1_000, 5_000)).toBeCloseTo(0.01)
  })

  it('keeps Sonnet 4.6 one-hour writes flat across its full 1M window', () => {
    expect(estimateCostUsd('claude-sonnet-4-6', 0, 0, 0, 400_000, 400_000)).toBeCloseTo(2.4)
  })

  it('applies the legacy long-context tier to Sonnet 4.5 one-hour writes', () => {
    expect(estimateCostUsd('claude-sonnet-4-5', 0, 0, 0, 400_000, 400_000)).toBeCloseTo(3.6)
  })

  it('shares one legacy long-context allowance across both TTL buckets', () => {
    // 400k writes split evenly: 200k @ (3.75/7.5) and 200k @ (6/12), each tier
    // getting half of the 200k allowance.
    expect(estimateCostUsd('claude-sonnet-4-5', 0, 0, 0, 400_000, 200_000)).toBeCloseTo(2.925)
  })

  it('never lowers a legacy long-context estimate as writes shift to 1-hour', () => {
    const costs = [0, 50_000, 100_000, 200_000, 300_000, 400_000].map((write1h) =>
      estimateCostUsd('claude-sonnet-4-5', 0, 0, 0, 400_000, write1h)!
    )
    for (let index = 1; index < costs.length; index++) {
      expect(costs[index]).toBeGreaterThan(costs[index - 1])
    }
  })

  it('still returns null for unknown models', () => {
    expect(estimateCostUsd('gpt-5', 0, 0, 0, 1_000_000, 1_000_000)).toBeNull()
  })
})

// Model IDs exactly as transcripts record them (dated snapshots, `anthropic/` prefixes,
// dotted aliases, `-thinking` suffixes). These moved here from claude-usage/store.test.ts:
// the store only forwards row fields, so the rate table is the owning layer.
describe('estimateCostUsd recorded model IDs', () => {
  // 1M of each bucket, all writes at the 5-minute TTL.
  const FULL = [1_000_000, 1_000_000, 1_000_000, 1_000_000, 0] as const
  // 300k of each bucket — past the 200k long-context threshold where a tier exists.
  const LARGE_CONTEXT = [300_000, 300_000, 300_000, 300_000, 0] as const

  it.each([
    ['claude-opus-4-7-20260416', FULL, 36.75],
    ['anthropic/claude-opus-4-8-20260528', FULL, 36.75],
    ['claude-opus-4.8-20260528', FULL, 36.75],
    ['claude-opus-4-9-20260630', FULL, 36.75],
    ['claude-opus-4.10-20260715', FULL, 36.75],
    ['claude-opus-5', FULL, 36.75],
    ['anthropic/claude-fable-5', FULL, 73.5],
    ['claude-sonnet-5-thinking', FULL, 14.7],
    ['claude-opus-4-1-20250805', FULL, 110.25],
    ['claude-opus-4-20250514', FULL, 110.25],
    ['claude-sonnet-5', LARGE_CONTEXT, 4.41],
    // The 4.5 tier premium only survives if `-4-5-` never matches the `-5` family regex.
    ['claude-sonnet-4-5-20250929', LARGE_CONTEXT, 8.07],
    ['claude-opus-4-5-20251101', LARGE_CONTEXT, 11.025],
    ['claude-sonnet-4.6-20260217', LARGE_CONTEXT, 6.615]
  ])('prices %s', (model, [input, output, cacheRead, cacheWrite, write1h], expected) => {
    expect(estimateCostUsd(model, input, output, cacheRead, cacheWrite, write1h)).toBeCloseTo(
      expected,
      6
    )
  })

  it('bills the 1-hour cache-write share above the 5-minute rate', () => {
    // 5 + 25 + 0.5 + (0.6 * 6.25 + 0.4 * 10); the flat 5m rate would give 36.75.
    expect(
      estimateCostUsd(
        'claude-opus-4-7-20260416',
        1_000_000,
        1_000_000,
        1_000_000,
        1_000_000,
        400_000
      )
    ).toBeCloseTo(38.25, 6)
  })
})

// Published Claude Sonnet 5 rates (platform.claude.com/docs/en/about-claude/pricing):
// $2 base input, $10 output, $0.20 cache hit, $2.50 5m write, $4 1h write per MTok.
// The $2/$10 launch price, announced as introductory through 2026-08-31, is now the
// standard price — the scheduled 2026-09-01 rise to $3/$15 was cancelled — so the rate
// is date-independent.
describe('estimateCostUsd Claude Sonnet 5 rates', () => {
  it('bills base input at $2/MTok', () => {
    expect(estimateCostUsd('claude-sonnet-5', 1_000_000, 0, 0, 0, 0)).toBeCloseTo(2)
  })

  it('bills output at $10/MTok', () => {
    expect(estimateCostUsd('claude-sonnet-5', 0, 1_000_000, 0, 0, 0)).toBeCloseTo(10)
  })

  it('bills cache hits at $0.20/MTok', () => {
    expect(estimateCostUsd('claude-sonnet-5', 0, 0, 1_000_000, 0, 0)).toBeCloseTo(0.2)
  })

  it('bills 5-minute cache writes at $2.50/MTok and 1-hour writes at $4/MTok', () => {
    expect(estimateCostUsd('claude-sonnet-5', 0, 0, 0, 1_000_000, 0)).toBeCloseTo(2.5)
    expect(estimateCostUsd('claude-sonnet-5', 0, 0, 0, 1_000_000, 1_000_000)).toBeCloseTo(4)
  })

  it('keeps the full 1M window at flat rates with no long-context tier', () => {
    expect(estimateCostUsd('claude-sonnet-5', 1_000_000, 0, 0, 0, 0)).toBeCloseTo(
      estimateCostUsd('claude-sonnet-5', 500_000, 0, 0, 0, 0)! * 2
    )
  })
})
