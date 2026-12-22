import { useState } from 'react'
import { Check } from 'lucide-react'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '../ui/tooltip'
import { formatUsageTokens } from './usage-overview-model'
import { usageProviderColorClass } from './usage-provider-colors'
import { formatOverviewDayLabel } from './usage-overview-sections'
import { completedIssueCountOf, type CompletedIssuesView } from './usage-completed-issues'
import type { UsageOverviewDailyPoint, UsageProviderOverview } from './usage-overview-types'
import { cn } from '@/lib/utils'
import { getIntlLocale, translate } from '@/i18n/i18n'

type Props = {
  days: UsageOverviewDailyPoint[]
  providers: UsageProviderOverview[]
  /** Daily completed-issue counts; absent or loading renders no axis. */
  completedIssues?: CompletedIssuesView
}

// Per-bar totals only fit narrow windows; wider ones carry the number in the tooltip.
const TOTAL_LABEL_MAX_DAYS = 12
// Roughly eight date ticks regardless of window: 7d up to all (42/90d).
const X_AXIS_TICK_COUNT = 8

export function UsageDailyTrendChart({
  days,
  providers,
  completedIssues
}: Props): React.JSX.Element {
  const [pin, setPin] = useState<{ window: string; day: string } | null>(null)
  const [issuesOn, setIssuesOn] = useState(true)
  // Catalog order decides stack and legend order; a provider with no tokens in
  // the window gets no segment and no legend entry.
  const activeProviders = providers.filter((provider) =>
    days.some((day) => day.tokensByProvider[provider.id] > 0)
  )
  const issuesView: CompletedIssuesView = completedIssues ?? { status: 'loading' }
  const issueCounts = days.map((day) => completedIssueCountOf(issuesView, day.day))
  let maxIssues = 0
  for (const count of issueCounts) {
    if (count !== null) {
      maxIssues = Math.max(maxIssues, count)
    }
  }
  const issueCoords = issueCounts.map((count, index) => ({
    x: ((index + 0.5) / Math.max(days.length, 1)) * 100,
    y: 97 - (maxIssues > 0 ? ((count ?? 0) / maxIssues) * 90 : 0)
  }))
  const issuePoints = issueCoords.map((point) => `${point.x},${point.y}`).join(' ')
  const issueArea =
    issueCoords.length > 1
      ? `${issuePoints} ${issueCoords.at(-1)?.x},100 ${issueCoords[0]?.x},100`
      : ''
  const showIssues = issuesView.status === 'ok' && issuesOn
  const hasAnyIssues = issueCounts.some((count) => (count ?? 0) > 0)
  const hasAnyTokens = days.some((day) => day.totalTokens > 0)
  const hasAnyData = hasAnyTokens || hasAnyIssues
  const showTotals = days.length <= TOTAL_LABEL_MAX_DAYS

  let maxTotal = 1
  // Why: usage history can be large enough to exceed V8's argument limit if
  // every day is spread into Math.max.
  for (const day of days) {
    maxTotal = Math.max(maxTotal, day.totalTokens)
  }

  const labelEvery = Math.max(1, Math.ceil(days.length / X_AXIS_TICK_COUNT))
  const tickIndexes: number[] = []
  for (let index = 0; index < days.length; index += labelEvery) {
    tickIndexes.push(index)
  }
  // The last day is ticked only when it does not crowd its neighbour: on the
  // default window the final interval is a single day, and two labels three
  // percent apart overlap once they are no longer truncated.
  const lastIndex = days.length - 1
  const lastRegularTick = tickIndexes.at(-1) ?? 0
  const appendedLastTick =
    lastIndex !== lastRegularTick && lastIndex - lastRegularTick >= Math.ceil(labelEvery / 2)
  if (appendedLastTick) {
    tickIndexes.push(lastIndex)
  }
  // Why: a 90-day window would spend most of the plot width on 4px gaps, leaving
  // the bars closer to hairlines than columns.
  const barGapClass = days.length > 45 ? 'gap-px' : 'gap-1'
  const windowTotal = days.reduce((sum, day) => sum + day.totalTokens, 0)
  const firstDayLabel = formatOverviewDayLabel(days[0]?.day ?? '')
  const lastDayLabel = formatOverviewDayLabel(days.at(-1)?.day ?? '')

  // A pin belongs to the window it was made in: a range switch moves the first
  // day, the stored key stops matching, and the highlight clears itself.
  const windowKey = `${days[0]?.day ?? ''}/${days.length}`
  const selectedDay = pin?.window === windowKey ? pin.day : null
  const selected =
    selectedDay === null ? null : (days.find((day) => day.day === selectedDay) ?? null)
  const issueLabel = (count: number): string =>
    translate('auto.components.stats.UsageDailyTrendChart.8e1b8e25ac', '{{total}} issues', {
      total: count.toLocaleString(getIntlLocale())
    })
  const dayLabel = (day: UsageOverviewDailyPoint): string => {
    const issueCount = completedIssueCountOf(issuesView, day.day)
    const base = translate(
      'auto.components.stats.UsageDailyTrendChart.27d3b49a4b',
      '{{date}} · {{tokens}} tokens',
      {
        date: formatOverviewDayLabel(day.day),
        tokens: formatUsageTokens(day.totalTokens)
      }
    )
    return issueCount === null ? base : `${base} · ${issueLabel(issueCount)}`
  }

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

      {!hasAnyData ? (
        <p className="text-xs text-muted-foreground">
          {translate(
            'auto.components.stats.UsageDailyTrendChart.b2167a338f',
            'No usage recorded in the last {{value0}} days',
            { value0: days.length }
          )}
        </p>
      ) : (
        <>
          <div className="flex items-stretch gap-2">
            <div className="relative min-w-0 flex-1">
              <TooltipProvider delayDuration={120}>
                {/* The summary label carries the window and its total, because the
                    per-day numbers are hover- or pin-only. */}
                <div
                  className={`flex h-44 items-end ${barGapClass}`}
                  role="group"
                  aria-label={translate(
                    'auto.components.stats.UsageDailyTrendChart.307358a3ee',
                    'Daily token usage by provider: {{value0}} to {{value1}}, {{value2}} tokens',
                    {
                      value0: firstDayLabel,
                      value1: lastDayLabel,
                      value2: formatUsageTokens(windowTotal)
                    }
                  )}
                >
                  {days.map((day) => {
                    const dayTotal = day.totalTokens
                    const segments = activeProviders.flatMap((provider) => {
                      const value = day.tokensByProvider[provider.id]
                      return value > 0 ? [{ provider, value }] : []
                    })
                    const issueCount = completedIssueCountOf(issuesView, day.day)
                    return (
                      <Tooltip key={day.day}>
                        <TooltipTrigger asChild>
                          <button
                            type="button"
                            aria-pressed={day.day === selectedDay}
                            aria-label={dayLabel(day)}
                            onClick={() =>
                              setPin(
                                day.day === selectedDay ? null : { window: windowKey, day: day.day }
                              )
                            }
                            className={cn(
                              'flex h-full min-w-0 flex-1 cursor-pointer flex-col rounded-sm p-0',
                              day.day === selectedDay ? 'bg-accent' : 'hover:bg-accent/50'
                            )}
                          >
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
                          </button>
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
                            {issueCount !== null ? (
                              <div>
                                {translate(
                                  'auto.components.stats.UsageDailyTrendChart.7c259c8ead',
                                  'Completed issues'
                                )}
                                : {issueCount.toLocaleString(getIntlLocale())}
                              </div>
                            ) : null}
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
              {showIssues && days.length > 1 ? (
                <svg
                  className="pointer-events-none absolute inset-0 h-full w-full"
                  viewBox="0 0 100 100"
                  preserveAspectRatio="none"
                  aria-hidden
                >
                  <polygon
                    className="fill-primary/10"
                    points={issueArea}
                    vectorEffect="non-scaling-stroke"
                  />
                  <polyline
                    fill="none"
                    className="stroke-primary"
                    strokeWidth="2"
                    strokeLinejoin="round"
                    strokeLinecap="round"
                    vectorEffect="non-scaling-stroke"
                    points={issuePoints}
                  />
                </svg>
              ) : null}
            </div>
            {showIssues ? (
              <div
                className={cn(
                  'flex w-8 shrink-0 flex-col justify-between border-l border-border/50 pl-1.5 text-right',
                  showTotals ? 'pb-4 pt-5' : 'py-1'
                )}
                aria-hidden
              >
                <span className="text-[10px] leading-none tabular-nums text-muted-foreground">
                  {maxIssues.toLocaleString(getIntlLocale())}
                </span>
                <span className="text-[10px] leading-none tabular-nums text-muted-foreground">
                  0
                </span>
              </div>
            ) : null}
          </div>

          {selected ? (
            <p className="mt-2 text-xs font-medium text-foreground" data-testid="pinned-day">
              {dayLabel(selected)}
            </p>
          ) : null}

          {/* Why: a tick sits over its own bar, not inside a bar-width cell — at
              30/90 days a flex-1 cell is narrower than "MM-DD" and truncates
              every label. Absolute ticks stay full width at any day count. */}
          <div className="relative mt-1 h-4" aria-hidden>
            {tickIndexes.map((index) => (
              <span
                key={days[index].day}
                className={`absolute whitespace-nowrap text-[10px] text-muted-foreground ${
                  appendedLastTick && index === lastIndex ? '-translate-x-full' : '-translate-x-1/2'
                }`}
                style={{ left: `${((index + 0.5) / days.length) * 100}%` }}
              >
                {days[index].day.slice(5)}
              </span>
            ))}
          </div>

          {activeProviders.length > 0 || issuesView.status !== 'loading' ? (
            <div className="mt-3 flex flex-wrap items-center gap-4 text-xs text-muted-foreground">
              {activeProviders.map((provider) => (
                <span key={provider.id} className="inline-flex items-center gap-2">
                  <span className={`size-2 rounded-full ${usageProviderColorClass(provider.id)}`} />
                  {provider.label}
                </span>
              ))}
              {issuesView.status === 'ok' ? (
                <button
                  type="button"
                  aria-pressed={issuesOn}
                  onClick={() => setIssuesOn((value) => !value)}
                  className="inline-flex items-center gap-1.5 rounded-sm px-1 py-0.5 hover:bg-accent/50"
                >
                  <span
                    className={cn('h-0.5 w-3 rounded-full bg-primary', !issuesOn && 'opacity-40')}
                    aria-hidden
                  />
                  {issuesOn ? <Check className="size-3" aria-hidden /> : null}
                  {translate(
                    'auto.components.stats.UsageDailyTrendChart.7c259c8ead',
                    'Completed issues'
                  )}
                </button>
              ) : issuesView.status === 'unavailable' ? (
                <span>
                  {translate(
                    'auto.components.stats.UsageDailyTrendChart.2b87d0e9d7',
                    'Completed-issue data unavailable'
                  )}
                </span>
              ) : null}
            </div>
          ) : null}
        </>
      )}
    </section>
  )
}
