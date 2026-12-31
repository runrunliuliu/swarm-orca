import { describe, expect, it } from 'vitest'
import type { AutoEvolveItem } from '../../../../shared/auto-evolve-center-types'
import {
  filterNotificationItems,
  groupNotificationItems,
  notificationFilterCounts,
  notificationNeedsAttention,
  notificationRetryAvailable,
  notificationSeverity,
  notificationSummary,
  safeWebUrl
} from './notification-stream-model'

const NOW = new Date(2026, 11, 31, 12, 0, 0).getTime()

function makeItem(overrides: Partial<AutoEvolveItem> = {}): AutoEvolveItem {
  return {
    id: 'item-1',
    repo: 'repo-a',
    issue: 42,
    title: 'Task title',
    state: 'delivered',
    kind: 'notification',
    reason: 'routine progress',
    head: 'abcdef1234567890',
    baselineOk: true,
    authorizationOk: true,
    budgetOk: true,
    activityAt: NOW - 60_000,
    ...overrides
  }
}

describe('notificationSeverity / attention', () => {
  it('marks merged history as success even when the attempt failed', () => {
    const item = makeItem({ state: 'Failed', taskFlow: { state: 'merged' } })
    expect(notificationSeverity(item)).toBe('success')
    expect(notificationNeedsAttention(item)).toBe(false)
  })

  it('marks failed and blocked states as attention', () => {
    expect(notificationSeverity(makeItem({ state: 'Failed' }))).toBe('danger')
    expect(notificationSeverity(makeItem({ state: 'Blocked' }))).toBe('warning')
    expect(notificationNeedsAttention(makeItem({ state: 'Failed' }))).toBe(true)
    expect(notificationNeedsAttention(makeItem({ state: 'Blocked' }))).toBe(true)
    expect(notificationNeedsAttention(makeItem({ state: 'delivered' }))).toBe(false)
  })
})

describe('notification filters and search', () => {
  const items = [
    makeItem({ id: 'fail', state: 'Failed', title: 'Broken build', issue: 11 }),
    makeItem({
      id: 'retry',
      state: 'delivered',
      title: 'Retry me',
      issue: 22,
      taskKey: 'task-1',
      retry: { attemptId: 'a1', eligible: true, authorized: false, reason: null }
    }),
    makeItem({
      id: 'merged',
      state: 'Failed',
      title: 'Landed fix',
      issue: 33,
      repo: 'repo-b',
      project: 'acme/repo-b',
      taskFlow: { state: 'merged', commit: 'abc123' }
    }),
    makeItem({ id: 'quiet', state: 'delivered', title: 'Quota wait', issue: 44 })
  ]

  it('counts each filter bucket', () => {
    expect(notificationFilterCounts(items)).toEqual({ all: 4, attention: 1, retry: 1, merged: 1 })
    expect(notificationRetryAvailable(items[1])).toBe(true)
  })

  it('never reports merged or keyless items as retryable', () => {
    const staleMerged = makeItem({
      id: 'merged-retry',
      taskKey: 'task-9',
      taskFlow: { state: 'merged' },
      retry: { attemptId: 'a1', eligible: true, authorized: false, reason: null }
    })
    const keyless = makeItem({
      id: 'keyless',
      taskKey: undefined,
      retry: { attemptId: 'a2', eligible: true, authorized: false, reason: null }
    })
    expect(notificationRetryAvailable(staleMerged)).toBe(false)
    expect(notificationRetryAvailable(keyless)).toBe(false)
    expect(notificationFilterCounts([staleMerged, keyless])).toEqual({
      all: 2,
      attention: 0,
      retry: 0,
      merged: 1
    })
  })

  it('applies filter and query together', () => {
    expect(filterNotificationItems(items, 'attention', '').map((item) => item.id)).toEqual(['fail'])
    expect(filterNotificationItems(items, 'retry', '').map((item) => item.id)).toEqual(['retry'])
    expect(filterNotificationItems(items, 'merged', '').map((item) => item.id)).toEqual(['merged'])
    expect(filterNotificationItems(items, 'all', '#33').map((item) => item.id)).toEqual(['merged'])
    expect(filterNotificationItems(items, 'all', 'repo-b').map((item) => item.id)).toEqual([
      'merged'
    ])
    expect(filterNotificationItems(items, 'all', 'missing').map((item) => item.id)).toEqual([])
  })
})

describe('groupNotificationItems', () => {
  it('groups by local day, newest first, with unknown timestamps last', () => {
    const yesterday = new Date(NOW)
    yesterday.setDate(yesterday.getDate() - 1)
    const older = new Date(NOW)
    older.setDate(older.getDate() - 3)
    const groups = groupNotificationItems(
      [
        makeItem({ id: 'old', activityAt: older.getTime() }),
        makeItem({ id: 'none', activityAt: null, startedAt: null }),
        makeItem({ id: 'today', activityAt: NOW - 1000 }),
        makeItem({ id: 'yesterday', activityAt: yesterday.getTime() })
      ],
      NOW
    )
    expect(groups.map((group) => group.kind)).toEqual(['today', 'yesterday', 'date', 'unknown'])
    expect(groups[0].items.map((item) => item.id)).toEqual(['today'])
    expect(groups[3].items.map((item) => item.id)).toEqual(['none'])
  })
})

describe('notificationSummary', () => {
  it('counts attention, retryable and merged items inside the last 7 days only', () => {
    const summary = notificationSummary(
      [
        makeItem({ id: 'fail', state: 'Failed', activityAt: NOW - 1000 }),
        makeItem({
          id: 'retry',
          state: 'delivered',
          activityAt: NOW - 2000,
          taskKey: 'task-1',
          retry: { attemptId: 'a1', eligible: true, authorized: false, reason: null }
        }),
        makeItem({ id: 'merged', taskFlow: { state: 'merged' }, activityAt: NOW - 3000 }),
        makeItem({
          id: 'old-merged',
          taskFlow: { state: 'merged' },
          activityAt: NOW - 8 * 24 * 60 * 60 * 1000
        })
      ],
      NOW
    )
    expect(summary).toEqual({ attention: 1, retry: 1, merged: 1 })
  })
})

describe('safeWebUrl', () => {
  it('accepts http(s) and rejects other schemes', () => {
    expect(safeWebUrl('https://example.com/pull/1')).toBe('https://example.com/pull/1')
    expect(safeWebUrl('http://example.com/pull/1')).toBe('http://example.com/pull/1')
    expect(safeWebUrl('javascript:alert(1)')).toBeNull()
    expect(safeWebUrl('not a url')).toBeNull()
    expect(safeWebUrl(null)).toBeNull()
  })
})
