import { useCallback, useMemo } from 'react'
import type {
  AutoEvolveCenterFeedMessage,
  AutoEvolveCenterSnapshot,
  AutoEvolveDelivery
} from '../../../../shared/auto-evolve-center-types'
import { useWorktreeById } from '@/store/selectors'
import {
  getAutoEvolveCenterFeedMessage,
  useAutoEvolveCenterFeedMessage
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
  | { status: 'head-unknown'; delivery: AutoEvolveDelivery }
  | {
      status: 'ready'
      delivery: AutoEvolveDelivery
      receipt: AutoEvolveDeliveryReceipt
      headDrift?: AutoEvolveDeliveryHeadDrift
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
  const deliveries = snapshot.items.flatMap((item) =>
    item.kind === 'delivery' &&
    item.merged !== true &&
    item.delivery?.worktreeId === worktreeId
      ? [item.delivery]
      : []
  )
  if (deliveries.length !== 1) {
    return { status: 'none' }
  }
  const delivery = deliveries[0]
  const liveHeadRaw = (liveHead ?? '').trim()
  const liveHeadNormalized = liveHeadRaw.toLowerCase()
  const reviewedHeadNormalized = delivery.reviewedHead.trim().toLowerCase()
  if (liveHeadNormalized === '') {
    return { status: 'head-unknown', delivery }
  }
  const headDrift =
    liveHeadNormalized === reviewedHeadNormalized
      ? undefined
      : { reviewedHead: delivery.reviewedHead, liveHead: liveHeadRaw }
  return {
    status: 'ready',
    delivery,
    receipt: {
      taskKey: delivery.taskKey,
      attemptId: delivery.attemptId,
      reviewedHead: delivery.reviewedHead,
      ...(headDrift === undefined ? {} : { liveHead: liveHeadRaw })
    },
    ...(headDrift === undefined ? {} : { headDrift })
  }
}

/**
 * The render-time lookup (for the confirm's drift section) plus a submit-time
 * resolver that re-reads the newest feed message, so a snapshot push that
 * landed while the panel was open is honoured — the same freshness rule the
 * entries apply to their eligibility re-projection (K1).
 */
export function useAutoEvolveDeliveryReceipt(worktreeId: string | undefined): {
  lookup: PendingAutoEvolveDeliveryLookup
  resolve: () => PendingAutoEvolveDeliveryLookup
} {
  const feed = useAutoEvolveCenterFeedMessage()
  const worktree = useWorktreeById(worktreeId ?? null)
  const liveHead = worktree?.head
  const lookup = useMemo(
    () =>
      lookupPendingAutoEvolveDelivery({
        snapshot: usableAutoEvolveDeliverySnapshot(feed),
        worktreeId,
        liveHead
      }),
    [feed, worktreeId, liveHead]
  )
  const resolve = useCallback(
    () =>
      lookupPendingAutoEvolveDelivery({
        snapshot: usableAutoEvolveDeliverySnapshot(getAutoEvolveCenterFeedMessage() ?? feed),
        worktreeId,
        liveHead
      }),
    [feed, worktreeId, liveHead]
  )
  return { lookup, resolve }
}
