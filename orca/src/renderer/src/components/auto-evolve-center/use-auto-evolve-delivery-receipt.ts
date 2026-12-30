import { useCallback, useMemo, useSyncExternalStore } from 'react'
import type { ExecutionHostId } from '../../../../shared/execution-host'
import type {
  AutoEvolveCenterFeedMessage,
  AutoEvolveCenterSnapshot,
  AutoEvolveDelivery,
  AutoEvolveDeliveryQueue
} from '../../../../shared/auto-evolve-center-types'
import { useAppStore } from '@/store'
import {
  getAutoEvolveCenterFeedMessage,
  subscribeAutoEvolveCenterFeed
} from './auto-evolve-center-feed'

/**
 * The Auto Evolve receipt a generic delivery entry owes the ledger (issue
 * #538): the sidebar context menu and the task page deliver the same
 * workspace the Reviews column's `AutoEvolveDeliverEntry` does, so they must
 * carry the same `deliveryReceipt` or the merge outcome never reaches
 * `record-merge` and the accepted item sits in DeliveryStream forever.
 *
 * The match is deliberately narrow: exactly one `kind: 'delivery'` item with
 * `merged !== true` whose recorded `delivery.worktreeId` is this workspace —
 * the same set the pending-delivery column renders. Zero or several matches,
 * an unconfigured center, an unavailable feed or a stale snapshot all resolve
 * to `none`, which leaves the ordinary delivery untouched.
 *
 * The hook reads the store only when the caller cannot hand it a HEAD: the
 * sidebar mounts it on every row, so it passes `liveHead`/`getLiveHead` from
 * props it already holds and the store selector below short-circuits before
 * touching state. `active` gates the feed subscription so a closed menu
 * subscribes to nothing; `resolve()` always reads live state at submit.
 */

/** Ledger coordinates forwarded into the instruction's `record-merge` step;
 *  identical in shape to `TaskWorkbenchDeliverInput['deliveryReceipt']`. */
export type AutoEvolveDeliveryReceipt = {
  taskKey: string
  attemptId: string
  reviewedHead: string
  /** Present only when the operator confirmed delivering a HEAD that moved
   *  after the accepted review (issue #381's drift rule, reused here). */
  liveHead?: string
}

/** HEAD moved past the accepted review; the confirm must state both SHAs. */
export type AutoEvolveDeliveryHeadDrift = {
  reviewedHead: string
  liveHead: string
}

export type PendingAutoEvolveDeliveryLookup =
  | { status: 'none' }
  /** A pending delivery exists but the live HEAD is unreadable, so drift
   *  cannot be ruled out — the entry refuses like `AutoEvolveDeliverEntry`. */
  | {
      status: 'head-unknown'
      delivery: AutoEvolveDelivery
      itemId: string
      /** AD6 (issue #701): the item's queue projection, when the backend sent one. */
      deliveryQueue?: AutoEvolveDeliveryQueue
    }
  | {
      status: 'ready'
      delivery: AutoEvolveDelivery
      /** Center item id — the `delivery-claim`/`delivery-report` target (AD4). */
      itemId: string
      receipt: AutoEvolveDeliveryReceipt
      headDrift?: AutoEvolveDeliveryHeadDrift
      /** AD6 (issue #701): the item's queue projection, when the backend sent one. */
      deliveryQueue?: AutoEvolveDeliveryQueue
    }

/** Only a good, current snapshot may pin a receipt: `stale` marks a snapshot
 *  whose latest refresh failed, which the center already treats as
 *  display-only and never backs a confirm with. */
export function usableAutoEvolveDeliverySnapshot(
  feed: AutoEvolveCenterFeedMessage | null
): AutoEvolveCenterSnapshot | null {
  return feed !== null && feed.status === 'ok' && !feed.stale ? feed.snapshot : null
}

export function lookupPendingAutoEvolveDelivery(args: {
  snapshot: AutoEvolveCenterSnapshot | null
  worktreeId: string | undefined
  liveHead: string | undefined
}): PendingAutoEvolveDeliveryLookup {
  const { snapshot, worktreeId, liveHead } = args
  if (snapshot === null || worktreeId === undefined || worktreeId === '') {
    return { status: 'none' }
  }
  const matches = snapshot.items.flatMap((item) =>
    item.kind === 'delivery' &&
    item.merged !== true &&
    item.delivery?.worktreeId === worktreeId
      ? [{ item, delivery: item.delivery }]
      : []
  )
  if (matches.length !== 1) {
    return { status: 'none' }
  }
  const { item, delivery } = matches[0]
  const queueFields =
    item.deliveryQueue === undefined ? {} : { deliveryQueue: item.deliveryQueue }
  const liveHeadRaw = (liveHead ?? '').trim()
  const liveHeadNormalized = liveHeadRaw.toLowerCase()
  const reviewedHeadNormalized = delivery.reviewedHead.trim().toLowerCase()
  if (liveHeadNormalized === '') {
    return { status: 'head-unknown', delivery, itemId: item.id, ...queueFields }
  }
  const headDrift =
    liveHeadNormalized === reviewedHeadNormalized
      ? undefined
      : { reviewedHead: delivery.reviewedHead, liveHead: liveHeadRaw }
  return {
    status: 'ready',
    delivery,
    itemId: item.id,
    receipt: {
      taskKey: delivery.taskKey,
      attemptId: delivery.attemptId,
      reviewedHead: delivery.reviewedHead,
      ...(headDrift === undefined ? {} : { liveHead: liveHeadRaw })
    },
    ...(headDrift === undefined ? {} : { headDrift }),
    ...queueFields
  }
}

// `useSyncExternalStore` cannot skip a subscription conditionally inside the
// hook, so an inactive entry swaps in these no-op halves: the listener set
// never grows and the snapshot stays `null` until `active` flips.
const subscribeInactiveAutoEvolveFeed = () => () => {}
const getInactiveAutoEvolveFeedMessage = (): null => null

/**
 * The render-time lookup (for the confirm's drift section) plus a submit-time
 * resolver that re-reads the newest feed message AND the caller's freshest
 * HEAD, so a snapshot push or HEAD move that landed while the panel was open
 * is honoured — the same freshness rule the entries apply to their
 * eligibility re-projection (K1, issue #381).
 */
export function useAutoEvolveDeliveryReceipt(args: {
  worktreeId: string | undefined
  /** False while the entry's menu/confirm is closed: no feed subscription,
   *  lookup pinned to `none`. `resolve()` still reads live state at submit. */
  active: boolean
  /** Host the worktree lives on; only the store fallback needs it. */
  executionHostId?: ExecutionHostId
  /** Live HEAD for the render-time lookup. `undefined` means "ask the store" —
   *  callers under the task-workbench store-free boundary omit it. */
  liveHead?: string
  /** Freshest live HEAD for the submit-time resolve. When omitted the resolve
   *  falls back to `liveHead`, then to a fresh store read. */
  getLiveHead?: () => string | undefined
}): {
  lookup: PendingAutoEvolveDeliveryLookup
  resolve: () => PendingAutoEvolveDeliveryLookup
} {
  const { worktreeId, active, executionHostId, liveHead, getLiveHead } = args
  const feed = useSyncExternalStore(
    active ? subscribeAutoEvolveCenterFeed : subscribeInactiveAutoEvolveFeed,
    active ? getAutoEvolveCenterFeedMessage : getInactiveAutoEvolveFeedMessage
  )
  // The store read exists for callers that cannot reach `@/store` themselves
  // (the task-workbench shell is store-free by contract). It runs only while
  // `liveHead` is caller-absent, so a row that hands its own HEAD — every
  // sidebar row — never evaluates `getKnownWorktreeById` at all.
  const storeLiveHead = useAppStore((state) =>
    liveHead !== undefined || worktreeId === undefined
      ? undefined
      : // `?.` keeps store-mocked hosts (tests that stub `@/store` with a
        // partial state) from throwing; the real state always defines it.
        state.getKnownWorktreeById?.(worktreeId, executionHostId)?.head
  )
  const effectiveLiveHead = liveHead !== undefined ? liveHead : storeLiveHead
  const lookup = useMemo<PendingAutoEvolveDeliveryLookup>(
    () =>
      active
        ? lookupPendingAutoEvolveDelivery({
            snapshot: usableAutoEvolveDeliverySnapshot(feed),
            worktreeId,
            liveHead: effectiveLiveHead
          })
        : { status: 'none' },
    [active, feed, worktreeId, effectiveLiveHead]
  )
  const resolve = useCallback(() => {
    const resolvedLiveHead =
      getLiveHead !== undefined
        ? getLiveHead()
        : liveHead !== undefined
          ? liveHead
          : worktreeId === undefined
            ? undefined
            : useAppStore
                .getState()
                .getKnownWorktreeById?.(worktreeId, executionHostId)?.head
    return lookupPendingAutoEvolveDelivery({
      snapshot: usableAutoEvolveDeliverySnapshot(getAutoEvolveCenterFeedMessage() ?? feed),
      worktreeId,
      liveHead: resolvedLiveHead
    })
  }, [feed, getLiveHead, liveHead, worktreeId, executionHostId])
  return { lookup, resolve }
}
