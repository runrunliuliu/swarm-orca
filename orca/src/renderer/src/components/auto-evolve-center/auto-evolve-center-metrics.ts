import type { AutoEvolveItem } from '../../../../shared/auto-evolve-center-types'
import { itemTaskFlowMerged } from './auto-evolve-center-model'

export type CenterRunBuckets = {
  running: number
  validating: number
  queued: number
}

const RUNNING_STATES = new Set(['Starting', 'Running'])
const VALIDATING_STATES = new Set(['Validating'])
const QUEUED_STATES = new Set(['Eligible', 'Candidate', 'Reserved'])

/** In-flight attempt counts for the overview metrics band (#718): only
 *  attempt states that mean "work is happening or waiting" — review,
 *  decision and terminal states never inflate the buckets. */
export function centerRunBuckets(items: readonly AutoEvolveItem[]): CenterRunBuckets {
  const buckets: CenterRunBuckets = { running: 0, validating: 0, queued: 0 }
  for (const item of items) {
    if (RUNNING_STATES.has(item.state)) {
      buckets.running += 1
    } else if (VALIDATING_STATES.has(item.state)) {
      buckets.validating += 1
    } else if (QUEUED_STATES.has(item.state)) {
      buckets.queued += 1
    }
  }
  return buckets
}

export type CenterDeliveryMetric = {
  /** Items the backend already proves delivered (same rule as reportKpis). */
  delivered: number
  /** `today` only when a delivered item has same-local-day activity; `snapshot`
   *  means the count covers whatever this snapshot holds; `unknown` when the
   *  snapshot carries no items at all, so no period claim is honest. */
  period: 'today' | 'snapshot' | 'unknown'
}

function sameLocalDay(a: number, b: number): boolean {
  const da = new Date(a)
  const db = new Date(b)
  return (
    da.getFullYear() === db.getFullYear() &&
    da.getMonth() === db.getMonth() &&
    da.getDate() === db.getDate()
  )
}

/** Delivery-volume metric for the overview band (#718). The period label is
 *  part of the value: "today" is claimed only with same-day delivered
 *  activity, never inferred from the report or assumed. */
export function overviewDeliveryMetric(
  items: readonly AutoEvolveItem[],
  now: number
): CenterDeliveryMetric {
  const deliveredItems = items.filter(
    (item) => item.state === 'Accepted' || itemTaskFlowMerged(item)
  )
  if (items.length === 0) {
    return { delivered: 0, period: 'unknown' }
  }
  // 'today' is claimed only when every counted delivery is same-day — a mixed
  // window would overclaim the older items as today's volume.
  const allToday = deliveredItems.every((item) => {
    const at = item.activityAt ?? item.startedAt ?? null
    return at !== null && sameLocalDay(at, now)
  })
  return {
    delivered: deliveredItems.length,
    period: deliveredItems.length > 0 && allToday ? 'today' : 'snapshot'
  }
}
