import { describe, expect, it } from 'vitest'
import type {
  AutoEvolveCenterFeedMessage,
  AutoEvolveCenterSnapshot,
  AutoEvolveItem
} from '../../../../shared/auto-evolve-center-types'
import {
  lookupPendingAutoEvolveDelivery,
  usableAutoEvolveDeliverySnapshot
} from './use-auto-evolve-delivery-receipt'

const WORKTREE_ID = 'repo-1::/work/issue-538'
const REVIEWED_HEAD = 'aaaa111122223333444455556666777788889999'
const LIVE_HEAD = 'bbbb222233334444555566667777888899990000'

function makeDeliveryItem(overrides: Partial<AutoEvolveItem> = {}): AutoEvolveItem {
  return {
    id: 'item-1',
    repo: 'repo-1',
    issue: 538,
    title: 'Accepted change',
    state: 'accepted',
    kind: 'delivery',
    reason: 'accepted',
    head: REVIEWED_HEAD,
    baselineOk: true,
    authorizationOk: true,
    budgetOk: true,
    delivery: {
      taskKey: 'repo-1:538',
      attemptId: 'att-1',
      reviewedHead: REVIEWED_HEAD,
      worktreeId: WORKTREE_ID
    },
    ...overrides
  }
}

function makeSnapshot(items: AutoEvolveItem[]): AutoEvolveCenterSnapshot {
  return { runs: [], items, policies: [] }
}

function makeFeed(
  overrides: Partial<AutoEvolveCenterFeedMessage> = {}
): AutoEvolveCenterFeedMessage {
  return {
    version: 1,
    configVersion: 'cfg',
    status: 'ok',
    snapshot: makeSnapshot([makeDeliveryItem()]),
    fetchedAt: 1,
    error: null,
    stale: false,
    ...overrides
  }
}

describe('usableAutoEvolveDeliverySnapshot', () => {
  it('keeps only a good, current snapshot', () => {
    expect(usableAutoEvolveDeliverySnapshot(null)).toBeNull()
    expect(usableAutoEvolveDeliverySnapshot(makeFeed({ status: 'loading' }))).toBeNull()
    expect(usableAutoEvolveDeliverySnapshot(makeFeed({ status: 'unconfigured' }))).toBeNull()
    expect(usableAutoEvolveDeliverySnapshot(makeFeed({ status: 'error' }))).toBeNull()
    expect(usableAutoEvolveDeliverySnapshot(makeFeed({ stale: true }))).toBeNull()
    expect(usableAutoEvolveDeliverySnapshot(makeFeed())).not.toBeNull()
  })
})

describe('lookupPendingAutoEvolveDelivery', () => {
  it('resolves none without a snapshot, a worktree id, or any match', () => {
    expect(
      lookupPendingAutoEvolveDelivery({ snapshot: null, worktreeId: WORKTREE_ID, liveHead: REVIEWED_HEAD })
    ).toEqual({ status: 'none' })
    expect(
      lookupPendingAutoEvolveDelivery({
        snapshot: makeSnapshot([makeDeliveryItem()]),
        worktreeId: undefined,
        liveHead: REVIEWED_HEAD
      })
    ).toEqual({ status: 'none' })
    expect(
      lookupPendingAutoEvolveDelivery({
        snapshot: makeSnapshot([makeDeliveryItem()]),
        worktreeId: 'repo-1::/work/other',
        liveHead: REVIEWED_HEAD
      })
    ).toEqual({ status: 'none' })
    expect(
      lookupPendingAutoEvolveDelivery({
        snapshot: makeSnapshot([makeDeliveryItem({ kind: 'review' })]),
        worktreeId: WORKTREE_ID,
        liveHead: REVIEWED_HEAD
      })
    ).toEqual({ status: 'none' })
  })

  it('ignores merged items and items without delivery coordinates', () => {
    expect(
      lookupPendingAutoEvolveDelivery({
        snapshot: makeSnapshot([makeDeliveryItem({ merged: true })]),
        worktreeId: WORKTREE_ID,
        liveHead: REVIEWED_HEAD
      })
    ).toEqual({ status: 'none' })
    expect(
      lookupPendingAutoEvolveDelivery({
        snapshot: makeSnapshot([makeDeliveryItem({ delivery: undefined })]),
        worktreeId: WORKTREE_ID,
        liveHead: REVIEWED_HEAD
      })
    ).toEqual({ status: 'none' })
  })

  it('resolves none when the match is not unique', () => {
    expect(
      lookupPendingAutoEvolveDelivery({
        snapshot: makeSnapshot([
          makeDeliveryItem(),
          makeDeliveryItem({ id: 'item-2', delivery: { ...makeDeliveryItem().delivery!, attemptId: 'att-2' } })
        ]),
        worktreeId: WORKTREE_ID,
        liveHead: REVIEWED_HEAD
      })
    ).toEqual({ status: 'none' })
  })

  it('returns the receipt without liveHead when HEAD still matches the review', () => {
    const lookup = lookupPendingAutoEvolveDelivery({
      snapshot: makeSnapshot([makeDeliveryItem()]),
      worktreeId: WORKTREE_ID,
      liveHead: `  ${REVIEWED_HEAD.toUpperCase()}  `
    })
    expect(lookup).toEqual({
      status: 'ready',
      itemId: 'item-1',
      delivery: makeDeliveryItem().delivery,
      receipt: {
        taskKey: 'repo-1:538',
        attemptId: 'att-1',
        reviewedHead: REVIEWED_HEAD
      }
    })
  })

  it('returns the receipt with liveHead and drift when HEAD moved', () => {
    const lookup = lookupPendingAutoEvolveDelivery({
      snapshot: makeSnapshot([makeDeliveryItem()]),
      worktreeId: WORKTREE_ID,
      liveHead: LIVE_HEAD
    })
    expect(lookup).toEqual({
      status: 'ready',
      itemId: 'item-1',
      delivery: makeDeliveryItem().delivery,
      receipt: {
        taskKey: 'repo-1:538',
        attemptId: 'att-1',
        reviewedHead: REVIEWED_HEAD,
        liveHead: LIVE_HEAD
      },
      headDrift: { reviewedHead: REVIEWED_HEAD, liveHead: LIVE_HEAD }
    })
  })

  it('carries the queue projection into ready and head-unknown lookups (AD6)', () => {
    const queue = {
      requestKey: 'req-1',
      stage: 'blocked',
      bucket: 'blocked',
      humanNeeded: true,
      attention: 'delivery_model_mismatch'
    }
    const item = makeDeliveryItem({ deliveryQueue: queue })
    const ready = lookupPendingAutoEvolveDelivery({
      snapshot: makeSnapshot([item]),
      worktreeId: WORKTREE_ID,
      liveHead: REVIEWED_HEAD
    })
    expect(ready.status).toBe('ready')
    expect(ready.status !== 'none' && ready.deliveryQueue).toEqual(queue)
    const unknown = lookupPendingAutoEvolveDelivery({
      snapshot: makeSnapshot([item]),
      worktreeId: WORKTREE_ID,
      liveHead: ''
    })
    expect(unknown.status).toBe('head-unknown')
    expect(unknown.status !== 'none' && unknown.deliveryQueue).toEqual(queue)
  })

  it('refuses as head-unknown when the live HEAD cannot be read', () => {
    for (const liveHead of ['', '   ', undefined]) {
      expect(
        lookupPendingAutoEvolveDelivery({
          snapshot: makeSnapshot([makeDeliveryItem()]),
          worktreeId: WORKTREE_ID,
          liveHead
        })
      ).toEqual({
        status: 'head-unknown',
        itemId: 'item-1',
        delivery: makeDeliveryItem().delivery
      })
    }
  })
})
