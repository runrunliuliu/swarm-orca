import { describe, expect, it } from 'vitest'
import type { AutoEvolveItem } from '../../../../shared/auto-evolve-center-types'
import { centerRunBuckets, overviewDeliveryMetric } from './auto-evolve-center-metrics'

const NOW = new Date('2026-03-10T12:00:00').getTime()

function makeItem(overrides: Partial<AutoEvolveItem> = {}): AutoEvolveItem {
  return {
    id: 'item-1',
    repo: 'repo-a',
    issue: 42,
    title: 'Task title',
    state: 'Running',
    kind: 'notification',
    reason: '',
    head: '',
    baselineOk: true,
    authorizationOk: true,
    budgetOk: true,
    ...overrides
  }
}

describe('centerRunBuckets', () => {
  it('counts only in-flight attempt states into running/validating/queued', () => {
    const buckets = centerRunBuckets([
      makeItem({ id: 'a', state: 'Starting' }),
      makeItem({ id: 'b', state: 'Running' }),
      makeItem({ id: 'c', state: 'Validating' }),
      makeItem({ id: 'd', state: 'Eligible' }),
      makeItem({ id: 'e', state: 'Candidate' }),
      makeItem({ id: 'f', state: 'Reserved' }),
      // Review, decision and terminal states never inflate the buckets.
      makeItem({ id: 'g', state: 'ReadyForReview' }),
      makeItem({ id: 'h', state: 'NeedsDecision' }),
      makeItem({ id: 'i', state: 'Accepted' }),
      makeItem({ id: 'j', state: 'Failed' })
    ])
    expect(buckets).toEqual({ running: 2, validating: 1, queued: 3 })
  })
})

describe('overviewDeliveryMetric', () => {
  it('reports unknown when the snapshot carries no items', () => {
    expect(overviewDeliveryMetric([], NOW)).toEqual({ delivered: 0, period: 'unknown' })
  })

  it('claims today only with same-local-day delivered activity', () => {
    const today = new Date(NOW)
    today.setHours(8, 0, 0, 0)
    const delivered = makeItem({
      id: 'd1',
      state: 'Accepted',
      activityAt: today.getTime()
    })
    const pending = makeItem({ id: 'p1', state: 'Running' })
    expect(overviewDeliveryMetric([delivered, pending], NOW)).toEqual({
      delivered: 1,
      period: 'today'
    })
  })

  it('does not claim today when delivered items span multiple days', () => {
    const today = new Date(NOW)
    today.setHours(8, 0, 0, 0)
    const delivered = [
      makeItem({ id: 'd1', state: 'Accepted', activityAt: today.getTime() }),
      makeItem({ id: 'd2', state: 'Accepted', activityAt: NOW - 26 * 3_600_000 })
    ]
    expect(overviewDeliveryMetric(delivered, NOW)).toEqual({
      delivered: 2,
      period: 'snapshot'
    })
  })

  it('falls back to snapshot when delivered items are older than today', () => {
    const yesterday = NOW - 26 * 3_600_000
    const delivered = makeItem({ id: 'd1', state: 'Accepted', activityAt: yesterday })
    const merged = makeItem({
      id: 'd2',
      state: 'Failed',
      taskFlow: { state: 'merged' }
    })
    expect(overviewDeliveryMetric([delivered, merged], NOW)).toEqual({
      delivered: 2,
      period: 'snapshot'
    })
  })
})
