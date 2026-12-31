import { useState } from 'react'
import { cn } from '@/lib/utils'
import { translate } from '@/i18n/i18n'
import type { AutoEvolveItem } from '../../../../shared/auto-evolve-center-types'
import type { AutoEvolveCenterView } from './auto-evolve-center-tabs'
import { recentCenterItems } from './auto-evolve-center-model'
import {
  CenterRunRow,
  isOverviewAbnormalItem,
  isOverviewDeliveredItem,
  isOverviewInFlightItem
} from './CenterOverviewRows'

type OverviewRunFilter = 'all' | 'in_flight' | 'delivered' | 'abnormal'

/**
 * Structured Recent runs & deliveries card (issue #758, design-14):
 * filter pills (`All / In flight / Delivered / Issues`) and two explicit
 * groups — In-flight pinned at the top, followed by recent history.
 */
export function CenterOverviewRecentRuns({
  items,
  now,
  pendingCount,
  onOpenView,
  showProjectBadges = false
}: {
  items: readonly AutoEvolveItem[]
  now: number
  pendingCount: number
  onOpenView: (view: AutoEvolveCenterView) => void
  showProjectBadges?: boolean
}): React.JSX.Element {
  const [runFilter, setRunFilter] = useState<OverviewRunFilter>('all')

  const inFlightItems = recentCenterItems(
    items.filter((item) => isOverviewInFlightItem(item)),
    items.length
  )
  const historyItems = recentCenterItems(
    items.filter((item) => !isOverviewInFlightItem(item)),
    8
  )
  const allVisibleRuns = [...inFlightItems, ...historyItems]
  const filterCounts = {
    all: allVisibleRuns.length,
    in_flight: inFlightItems.length,
    delivered: allVisibleRuns.filter((item) => isOverviewDeliveredItem(item)).length,
    abnormal: allVisibleRuns.filter((item) => isOverviewAbnormalItem(item)).length
  }

  const matchesFilter = (item: AutoEvolveItem): boolean => {
    switch (runFilter) {
      case 'in_flight':
        return isOverviewInFlightItem(item)
      case 'delivered':
        return isOverviewDeliveredItem(item)
      case 'abnormal':
        return isOverviewAbnormalItem(item)
      case 'all':
        return true
    }
  }

  const visibleInFlight = inFlightItems.filter(matchesFilter)
  const visibleHistory = historyItems.filter(matchesFilter)
  const filterOptions: { id: OverviewRunFilter; label: string; count: number }[] = [
    {
      id: 'all',
      label: translate('auto.components.auto-evolve-center.overview.filter.all', 'All'),
      count: filterCounts.all
    },
    {
      id: 'in_flight',
      label: translate('auto.components.auto-evolve-center.overview.filter.inFlight', 'In flight'),
      count: filterCounts.in_flight
    },
    {
      id: 'delivered',
      label: translate('auto.components.auto-evolve-center.overview.filter.delivered', 'Delivered'),
      count: filterCounts.delivered
    },
    {
      id: 'abnormal',
      label: translate('auto.components.auto-evolve-center.overview.filter.abnormal', 'Issues'),
      count: filterCounts.abnormal
    }
  ]

  return (
    <section
      className="ae-card ae-overview-runs-card flex flex-col overflow-hidden"
      data-testid="auto-evolve-recent-runs"
    >
      <header className="ae-hairline-b flex flex-wrap items-center justify-between gap-2 px-4 py-2">
        <h3 className="text-xs font-semibold text-foreground">
          {translate(
            'auto.components.auto-evolve-center.overview.recentRuns',
            'Recent runs & deliveries'
          )}
        </h3>
        <div
          className="ae-overview-filter-pills tabular-nums"
          role="group"
          aria-label={translate(
            'auto.components.auto-evolve-center.overview.filter.ariaLabel',
            'Filter recent runs'
          )}
        >
          {filterOptions.map((option) => {
            const active = runFilter === option.id
            return (
              <button
                key={option.id}
                type="button"
                aria-pressed={active}
                data-testid={`overview-filter-${option.id}`}
                className={cn('ae-overview-pill-btn', active && 'is-active')}
                onClick={() => setRunFilter(option.id)}
              >
                <span>{option.label}</span>
                <span className="ae-overview-pill-cnt">{option.count}</span>
              </button>
            )
          })}
        </div>
      </header>
      {allVisibleRuns.length === 0 ? (
        <p className="px-4 py-6 text-center text-xs text-muted-foreground">
          {translate(
            'auto.components.auto-evolve-center.overview.noRuns',
            'No Auto Evolve tasks recorded yet.'
          )}
        </p>
      ) : visibleInFlight.length === 0 && visibleHistory.length === 0 ? (
        <p
          className="px-4 py-6 text-center text-xs text-muted-foreground"
          data-testid="overview-filter-empty"
        >
          {translate(
            'auto.components.auto-evolve-center.overview.noFilteredRuns',
            'No tasks match this filter.'
          )}
        </p>
      ) : (
        <div className="flex flex-col">
          {visibleInFlight.length > 0 ? (
            <div data-testid="overview-group-in-flight">
              <div className="ae-overview-group-bar">
                <span>
                  {translate(
                    'auto.components.auto-evolve-center.overview.groupInFlight',
                    'In flight ({{count}})',
                    { count: visibleInFlight.length }
                  )}
                </span>
                <span>
                  {translate(
                    'auto.components.auto-evolve-center.overview.groupInFlightSub',
                    'Live sync'
                  )}
                </span>
              </div>
              <ul className="ae-rows flex flex-col">
                {visibleInFlight.map((item) => (
                  <CenterRunRow
                    key={item.id}
                    item={item}
                    now={now}
                    onOpenStream={onOpenView}
                    showProjectBadge={showProjectBadges}
                  />
                ))}
              </ul>
            </div>
          ) : null}
          {visibleHistory.length > 0 ? (
            <div data-testid="overview-group-history">
              <div
                className={cn(
                  'ae-overview-group-bar',
                  visibleInFlight.length > 0 && 'ae-overview-group-bar--after'
                )}
              >
                <span>
                  {pendingCount > 0
                    ? translate(
                        'auto.components.auto-evolve-center.overview.groupHistoryHiddenPending',
                        'Recent history (pending items hidden above)'
                      )
                    : translate(
                        'auto.components.auto-evolve-center.overview.groupHistory',
                        'Recent history'
                      )}
                </span>
                <span>
                  {translate(
                    'auto.components.auto-evolve-center.overview.recentRunsSub',
                    'Newest activity first'
                  )}
                </span>
              </div>
              <ul className="ae-rows flex flex-col">
                {visibleHistory.map((item) => (
                  <CenterRunRow
                    key={item.id}
                    item={item}
                    now={now}
                    onOpenStream={onOpenView}
                    showProjectBadge={showProjectBadges}
                  />
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      )}
    </section>
  )
}
