import type { QuotaRoutingStatus } from '../../../../shared/agent-quota-routing-types'
import { translate } from '@/i18n/i18n'
import { SegmentedControl } from './SegmentedControl'
import { poolHealth, type PoolFilter } from './pool-quota-format'

const POOL_FILTERS: readonly PoolFilter[] = ['all', 'healthy', 'cooling']

export function PoolOverviewBar({
  status,
  coolingCount,
  filter,
  onFilterChange,
  now
}: {
  status: QuotaRoutingStatus
  coolingCount: number
  filter: PoolFilter
  onFilterChange: (filter: PoolFilter) => void
  now: number
}): React.JSX.Element {
  const inFlight = status.pools.reduce((sum, pool) => sum + pool.snapshot.activeInFlight, 0)
  const maxConcurrency = status.pools.reduce((sum, pool) => sum + pool.config.maxConcurrency, 0)
  const counts: Record<PoolFilter, number> = {
    all: status.pools.length,
    healthy: status.pools.filter((pool) => poolHealth(pool, now) === 'healthy').length,
    cooling: coolingCount
  }
  const filterLabels: Record<PoolFilter, string> = {
    all: translate('auto.components.quota-routing.QuotaRoutingPage.filterAll', 'All'),
    healthy: translate('auto.components.quota-routing.QuotaRoutingPage.filterHealthy', 'Healthy'),
    cooling: translate(
      'auto.components.quota-routing.QuotaRoutingPage.filterCooling',
      'Cooling down'
    )
  }

  return (
    <div className="flex flex-wrap items-center justify-between gap-2" data-testid="pool-overview">
      <p className="text-xs text-muted-foreground">
        {translate(
          'auto.components.quota-routing.QuotaRoutingPage.overview',
          '{{value0}} pools · {{value1}} candidates · {{value2}}/{{value3}} launches in flight',
          {
            value0: status.poolCount,
            value1: status.candidateCount,
            value2: inFlight,
            value3: maxConcurrency
          }
        )}
        {coolingCount > 0
          ? ` · ${translate(
              'auto.components.quota-routing.QuotaRoutingPage.coolingCount',
              '{{value0}} cooling down',
              { value0: coolingCount }
            )}`
          : ''}
      </p>
      <SegmentedControl
        label={translate(
          'auto.components.quota-routing.QuotaRoutingPage.filterLabel',
          'Filter pools'
        )}
        value={filter}
        onChange={onFilterChange}
        options={POOL_FILTERS.map((entry) => ({
          value: entry,
          label: `${filterLabels[entry]} ${counts[entry]}`
        }))}
      />
    </div>
  )
}
