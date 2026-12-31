import type { AutoEvolveItem } from '../../../../shared/auto-evolve-center-types'
import { itemProject, itemTaskFlowMerged } from './auto-evolve-center-model'

export type NotificationSeverity = 'danger' | 'warning' | 'success' | 'neutral'
export type NotificationFilter = 'all' | 'attention' | 'retry' | 'merged'
export type NotificationDayKind = 'today' | 'yesterday' | 'date' | 'unknown'

export type NotificationDayGroup = {
  key: string
  kind: NotificationDayKind
  /** Newest item timestamp in the group; 0 for the unknown bucket. */
  at: number
  items: AutoEvolveItem[]
}

export type NotificationSummary = {
  attention: number
  retry: number
  merged: number
}

export function notificationTimestamp(item: AutoEvolveItem): number | null {
  const at = item.activityAt ?? item.startedAt ?? null
  return typeof at === 'number' && Number.isFinite(at) ? at : null
}

/** Only http(s) URLs become anchors; PR links stay server-derived but the
 *  renderer still refuses any other scheme before rendering them. */
export function safeWebUrl(value: string | null | undefined): string | null {
  if (!value) {
    return null
  }
  try {
    const url = new URL(value)
    return url.protocol === 'https:' || url.protocol === 'http:' ? value : null
  } catch {
    return null
  }
}

export function notificationSeverity(item: AutoEvolveItem): NotificationSeverity {
  if (itemTaskFlowMerged(item) || item.state === 'Accepted') {
    return 'success'
  }
  if (item.state === 'Failed' || item.taskFlow?.state === 'failed') {
    return 'danger'
  }
  if (
    item.state === 'Blocked' ||
    item.state === 'Rejected' ||
    item.taskFlow?.state === 'pending_reverify'
  ) {
    return 'warning'
  }
  return 'neutral'
}

export function notificationNeedsAttention(item: AutoEvolveItem): boolean {
  const severity = notificationSeverity(item)
  return severity === 'danger' || severity === 'warning'
}

export function notificationRetryAvailable(item: AutoEvolveItem): boolean {
  // Mirrors RetryApproval's own gate: no task key means authorizeRetry has no
  // target, and merged history must not resurface as retryable.
  return (
    !itemTaskFlowMerged(item) &&
    Boolean(item.taskKey) &&
    item.retry?.eligible === true &&
    item.retry.authorized !== true
  )
}

export function notificationMatchesFilter(
  item: AutoEvolveItem,
  filter: NotificationFilter
): boolean {
  switch (filter) {
    case 'all':
      return true
    case 'attention':
      return notificationNeedsAttention(item)
    case 'retry':
      return notificationRetryAvailable(item)
    case 'merged':
      return itemTaskFlowMerged(item)
  }
}

export function notificationLocalDateKey(epochMs: number): string {
  const date = new Date(epochMs)
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}

export function notificationDayKind(
  at: number,
  now: number
): Exclude<NotificationDayKind, 'unknown'> {
  const today = notificationLocalDateKey(now)
  const day = notificationLocalDateKey(at)
  if (day === today) {
    return 'today'
  }
  const yesterday = new Date(now)
  yesterday.setDate(yesterday.getDate() - 1)
  return day === notificationLocalDateKey(yesterday.getTime()) ? 'yesterday' : 'date'
}

function notificationSearchText(item: AutoEvolveItem): string {
  return [
    item.title,
    itemProject(item),
    item.repo,
    item.project ?? '',
    item.issue ? `#${item.issue}` : '',
    String(item.issue ?? '')
  ]
    .join(' ')
    .toLowerCase()
}

export function filterNotificationItems(
  items: readonly AutoEvolveItem[],
  filter: NotificationFilter,
  query: string
): AutoEvolveItem[] {
  const needle = query.trim().toLowerCase()
  return items.filter(
    (item) =>
      notificationMatchesFilter(item, filter) &&
      (!needle || notificationSearchText(item).includes(needle))
  )
}

export function notificationFilterCounts(
  items: readonly AutoEvolveItem[]
): Record<NotificationFilter, number> {
  return {
    all: items.length,
    attention: items.filter(notificationNeedsAttention).length,
    retry: items.filter(notificationRetryAvailable).length,
    merged: items.filter(itemTaskFlowMerged).length
  }
}

export function groupNotificationItems(
  items: readonly AutoEvolveItem[],
  now: number
): NotificationDayGroup[] {
  const sorted = [...items].sort(
    (a, b) => (notificationTimestamp(b) ?? -1) - (notificationTimestamp(a) ?? -1)
  )
  const groups: NotificationDayGroup[] = []
  for (const item of sorted) {
    const at = notificationTimestamp(item)
    const key = at === null ? 'unknown' : notificationLocalDateKey(at)
    const kind = at === null ? 'unknown' : notificationDayKind(at, now)
    const last = groups.at(-1)
    if (last && last.key === key) {
      last.items.push(item)
      continue
    }
    groups.push({ key, kind, at: at ?? 0, items: [item] })
  }
  return groups
}

export function notificationSummary(
  items: readonly AutoEvolveItem[],
  now: number
): NotificationSummary {
  const since = now - 7 * 24 * 60 * 60 * 1000
  const recent = items.filter((item) => {
    const at = notificationTimestamp(item)
    return at !== null && at >= since
  })
  return {
    attention: recent.filter(notificationNeedsAttention).length,
    retry: recent.filter(notificationRetryAvailable).length,
    merged: recent.filter(itemTaskFlowMerged).length
  }
}
