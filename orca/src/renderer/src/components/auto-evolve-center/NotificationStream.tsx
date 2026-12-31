import { useState } from 'react'
import { cn } from '@/lib/utils'
import { translate } from '@/i18n/i18n'
import type { AutoEvolveItem } from '../../../../shared/auto-evolve-center-types'
import { NotificationRow } from './NotificationRow'
import type { AutoEvolveCenterModel } from './use-auto-evolve-center'
import {
  filterNotificationItems,
  groupNotificationItems,
  notificationFilterCounts,
  type NotificationDayGroup,
  type NotificationFilter
} from './notification-stream-model'

const FILTERS: readonly NotificationFilter[] = ['all', 'attention', 'retry', 'merged']

function filterLabel(filter: NotificationFilter): string {
  switch (filter) {
    case 'all':
      return translate('auto.components.auto-evolve-center.notifications.filter.all', 'All')
    case 'attention':
      return translate(
        'auto.components.auto-evolve-center.notifications.filter.attention',
        'Needs attention'
      )
    case 'retry':
      return translate('auto.components.auto-evolve-center.notifications.filter.retry', 'Retryable')
    case 'merged':
      return translate('auto.components.auto-evolve-center.notifications.filter.merged', 'Merged')
  }
}

function groupLabel(group: NotificationDayGroup): string {
  if (group.kind === 'today') {
    return translate(
      'auto.components.auto-evolve-center.notifications.group.today',
      'Today ({{date}})',
      { date: group.key }
    )
  }
  if (group.kind === 'yesterday') {
    return translate(
      'auto.components.auto-evolve-center.notifications.group.yesterday',
      'Yesterday ({{date}})',
      { date: group.key }
    )
  }
  if (group.kind === 'date') {
    return group.key
  }
  return translate('auto.components.auto-evolve-center.notifications.group.unknown', 'Unknown time')
}

/** Notifications stream (issue #759, design-15): filter pills + local search,
 *  day grouping with explicit times, severity coding, readable reasons and
 *  collapsed technical details. Retry/re-verify/sync keep the existing gates. */
export function NotificationStream({
  model,
  items
}: {
  model: AutoEvolveCenterModel
  items: AutoEvolveItem[]
}): React.JSX.Element {
  const [filter, setFilter] = useState<NotificationFilter>('all')
  const [query, setQuery] = useState('')
  const now = model.now
  const searchedItems = filterNotificationItems(items, 'all', query)
  const counts = notificationFilterCounts(searchedItems)
  const visibleItems = filterNotificationItems(items, filter, query)
  const groups = groupNotificationItems(visibleItems, now)

  return (
    <section
      className="ae-card ae-notification-panel flex flex-col overflow-hidden"
      data-testid="notification-stream"
    >
      <div className="ae-notification-toolbar">
        <div
          className="ae-notification-filter-pills tabular-nums"
          role="group"
          aria-label={translate(
            'auto.components.auto-evolve-center.notifications.filter.ariaLabel',
            'Filter notifications'
          )}
        >
          {FILTERS.map((id) => {
            const active = filter === id
            const count = counts[id]
            return (
              <button
                key={id}
                type="button"
                aria-pressed={active}
                data-testid={`notification-filter-${id}`}
                className={cn('ae-notification-pill-btn', active && 'is-active')}
                onClick={() => setFilter(id)}
              >
                <span>{filterLabel(id)}</span>
                <span
                  className={cn(
                    'ae-notification-pill-cnt',
                    id === 'attention' && count > 0 && 'is-attention'
                  )}
                >
                  {count}
                </span>
              </button>
            )
          })}
        </div>
        <input
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          aria-label={translate(
            'auto.components.auto-evolve-center.notifications.searchLabel',
            'Search notifications'
          )}
          placeholder={translate(
            'auto.components.auto-evolve-center.notifications.searchPlaceholder',
            'Filter by #issue, title, or repo…'
          )}
          className="ae-field ae-notification-search"
        />
      </div>
      {items.length === 0 ? (
        <p className="px-4 py-6 text-center text-xs text-muted-foreground">
          {translate(
            'auto.components.auto-evolve-center.stream.emptyNotifications',
            'No notifications.'
          )}
        </p>
      ) : visibleItems.length === 0 ? (
        <p
          className="px-4 py-6 text-center text-xs text-muted-foreground"
          data-testid="notification-filter-empty"
        >
          {translate(
            'auto.components.auto-evolve-center.notifications.emptyFiltered',
            'No notifications match this filter.'
          )}
        </p>
      ) : (
        <div className="ae-notification-groups">
          {groups.map((group) => (
            <div key={group.key} data-testid={`notification-group-${group.kind}`}>
              <div className="ae-notification-group-bar">
                <span>{groupLabel(group)}</span>
                <span className="tabular-nums">{group.items.length}</span>
              </div>
              <ul className="ae-notification-rows">
                {group.items.map((item) => (
                  <NotificationRow
                    key={item.id}
                    model={model}
                    item={item}
                    now={now}
                    dayKind={group.kind}
                  />
                ))}
              </ul>
            </div>
          ))}
        </div>
      )}
    </section>
  )
}
