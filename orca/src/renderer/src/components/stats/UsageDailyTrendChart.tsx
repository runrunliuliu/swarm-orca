import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '../ui/tooltip'
import { formatUsageTokens } from './usage-overview-model'
import { usageProviderColorClass } from './usage-provider-colors'
import { formatOverviewDayLabel } from './usage-overview-sections'
import type { UsageOverviewDailyPoint, UsageProviderOverview } from './usage-overview-types'
import { getIntlLocale, translate } from '@/i18n/i18n'

type Props = {
  days: UsageOverviewDailyPoint[]
  providers: UsageProviderOverview[]
}

// Per-bar totals only fit narrow windows; wider ones carry the number in the tooltip.
const TOTAL_LABEL_MAX_DAYS = 12

export function UsageDailyTrendChart({ days, providers }: Props): React.JSX.Element {
  // Catalog order decides stack and legend order; a provider with no tokens in
  // the window gets no segment and no legend entry.
  const activeProviders = providers.filter((provider) =>
    days.some((day) => day.tokensByProvider[provider.id] > 0)
  )
  const hasAnyTokens = days.some((day) => day.totalTokens > 0)
  const showTotals = days.length <= TOTAL_LABEL_MAX_DAYS

  let maxTotal = 1
  // Why: usage history can be large enough to exceed V8's argument limit if
  // every day is spread into Math.max.
  for (const day of days) {
    maxTotal = Math.max(maxTotal, day.totalTokens)
  }

  // ~8 x-axis ticks however wide the window is (7d up to all→42/90d).
  const labelEvery = Math.max(1, Math.ceil(days.length / 8))

  return (
    <section className="rounded-lg border border-border/60 bg-card/40 p-4">
      <div className="mb-3">
        <h4 className="text-sm font-semibold text-foreground">
          {translate('auto.components.stats.UsageDailyTrendChart.a1f4c9e2b7', 'Daily token trend')}
        </h4>
        <p className="text-xs text-muted-foreground">
          {translate(
            'auto.components.stats.UsageDailyTrendChart.d3e8b1f6a2',
            'Tokens per day, stacked by provider. Hover a day for the breakdown.'
          )}
        </p>
      </div>

      {!hasAnyTokens ? (
        <p className="text-xs text-muted-foreground">
          {translate(
            'auto.components.stats.UsageOverviewPane.empty',
            'No usage records in this range'
          )}
        </p>
      ) : (
        <>
          <TooltipProvider delayDuration={120}>
            <div
              className="flex h-44 items-end gap-1"
              aria-label={translate(
                'auto.components.stats.UsageDailyTrendChart.b7d2e5f1c4',
                'Daily token usage by provider'
              )}
            >
              {days.map((day) => {
                const dayTotal = day.totalTokens
                const segments = activeProviders.flatMap((provider) => {
                  const value = day.tokensByProvider[provider.id]
                  return value > 0 ? [{ provider, value }] : []
                })
                return (
                  <Tooltip key={day.day}>
                    <TooltipTrigger asChild>
                      <div className="flex h-full min-w-0 flex-1 cursor-default flex-col">
                        {showTotals ? (
                          <span className="truncate text-center text-[10px] text-muted-foreground">
                            {dayTotal > 0 ? formatUsageTokens(dayTotal) : ''}
                          </span>
                        ) : null}
                        <div className="flex min-h-0 flex-1 flex-col justify-end">
                          {dayTotal > 0 ? (
                            <div
                              className="flex w-full flex-col overflow-hidden rounded-t-sm"
                              style={{ height: `${(dayTotal / maxTotal) * 100}%` }}
                            >
                              {/* Reversed so the first catalog provider forms the base. */}
                              {segments.toReversed().map(({ provider, value }) => (
                                <div
                                  key={provider.id}
                                  className={usageProviderColorClass(provider.id)}
                                  style={{ height: `${(value / dayTotal) * 100}%` }}
                                />
                              ))}
                            </div>
                          ) : null}
                        </div>
                      </div>
                    </TooltipTrigger>
                    <TooltipContent side="top" sideOffset={8}>
                      <div className="text-xs">
                        <div>{formatOverviewDayLabel(day.day)}</div>
                        <div>
                          {formatUsageTokens(dayTotal)}{' '}
                          {translate(
                            'auto.components.stats.usage.overview.sections.6762f6a682',
                            'tokens'
                          )}
                        </div>
                        {segments.map(({ provider, value }) => (
                          <div key={provider.id} className="flex items-center gap-1.5">
                            <span
                              className={`size-2 shrink-0 rounded-full ${usageProviderColorClass(provider.id)}`}
                            />
                            {provider.label}: {value.toLocaleString(getIntlLocale())}
                          </div>
                        ))}
                      </div>
                    </TooltipContent>
                  </Tooltip>
                )
              })}
            </div>
          </TooltipProvider>

          <div className="mt-1 flex gap-1" aria-hidden>
            {days.map((day, index) => (
              <span
                key={day.day}
                className="min-w-0 flex-1 truncate text-center text-[10px] text-muted-foreground"
              >
                {index % labelEvery === 0 || index === days.length - 1
                  ? day.day.slice(5)
                  : ''}
              </span>
            ))}
          </div>

          {activeProviders.length > 0 ? (
            <div className="mt-3 flex flex-wrap gap-4 text-xs text-muted-foreground">
              {activeProviders.map((provider) => (
                <span key={provider.id} className="inline-flex items-center gap-2">
                  <span className={`size-2 rounded-full ${usageProviderColorClass(provider.id)}`} />
                  {provider.label}
                </span>
              ))}
            </div>
          ) : null}
        </>
      )}
    </section>
  )
}
