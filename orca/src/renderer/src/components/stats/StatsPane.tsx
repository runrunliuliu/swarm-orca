import { useEffect, useState } from 'react'
import { BarChart3, Bot, Check, ChevronDown, Clock, GitPullRequest } from 'lucide-react'
import { useAppStore } from '../../store'
import { StatCard } from './StatCard'
import { GrokUsagePane } from './GrokUsagePane'
import type { OverviewSelection } from './usage-overview-types'
import { UsageOverviewPane } from './UsageOverviewPane'
import {
  buildUsageTabOptions,
  isUsageProviderId,
  OVERVIEW_TAB_LABEL,
  USAGE_PROVIDER_PANES,
  usageProviderTabLabel,
  type UsageTab
} from './usage-provider-tabs'
import { Button } from '../ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from '../ui/dropdown-menu'
import { AgentIcon } from '@/lib/agent-catalog'
import { getIntlLocale, translate } from '@/i18n/i18n'
export { getStatsPaneSearchEntries } from './stats-search'

function formatDuration(ms: number): string {
  if (ms <= 0) {
    return '0m'
  }

  const totalMinutes = Math.floor(ms / 60_000)
  const totalHours = Math.floor(totalMinutes / 60)
  const totalDays = Math.floor(totalHours / 24)
  const remainingHours = totalHours % 24
  const remainingMinutes = totalMinutes % 60

  if (totalDays > 0) {
    return `${totalDays}d ${remainingHours}h`
  }
  if (totalHours > 0) {
    return `${totalHours}h ${remainingMinutes}m`
  }
  return `${totalMinutes}m`
}

function formatTrackingSince(timestamp: number | null): string {
  if (!timestamp) {
    return ''
  }
  const date = new Date(timestamp)
  return translate('auto.components.stats.StatsPane.trackingSince', 'Tracking since {{value0}}', {
    value0: date.toLocaleDateString(getIntlLocale(), {
      month: 'short',
      day: 'numeric',
      year: 'numeric'
    })
  })
}

function UsageAnalyticsOptionIcon({ tab }: { tab: UsageTab }): React.JSX.Element {
  if (tab === 'overview') {
    return <BarChart3 className="size-3.5 text-muted-foreground" />
  }
  return <AgentIcon agent={tab} size={14} />
}

/** One panel per tab: the overview, then whichever source the catalog tab names, then Grok. */
function ActiveUsagePanel({
  tab,
  selection,
  onSelectionChange
}: {
  tab: UsageTab
  selection: OverviewSelection
  onSelectionChange: (selection: OverviewSelection) => void
}): React.JSX.Element {
  if (tab === 'overview') {
    return <UsageOverviewPane selection={selection} onSelectionChange={onSelectionChange} />
  }
  if (tab === 'grok') {
    return <GrokUsagePane />
  }
  const ProviderPane = USAGE_PROVIDER_PANES[tab]
  return <ProviderPane />
}

export function StatsPane(): React.JSX.Element {
  const summary = useAppStore((s) => s.statsSummary)
  const fetchStatsSummary = useAppStore((s) => s.fetchStatsSummary)
  const recordFeatureInteraction = useAppStore((s) => s.recordFeatureInteraction)
  const [overviewSelection, setOverviewSelection] = useState<OverviewSelection>({
    scope: 'orca',
    range: '30d'
  })
  const usageProviderCatalog = useAppStore((s) => s.usageProviderCatalog)
  const usageProviderCatalogError = useAppStore((s) => s.usageProviderCatalogError)
  const fetchUsageProviderCatalog = useAppStore((s) => s.fetchUsageProviderCatalog)
  const [activeUsageTab, setActiveUsageTab] = useState<UsageTab>('overview')
  const usageTabOptions = buildUsageTabOptions(usageProviderCatalog)
  // A tab kept from an earlier catalog read still renders its own pane: the panel is backed by
  // that source's slice, not by the list, so a failed refresh cannot blank the page.
  const activeUsageOption = usageTabOptions.find((option) => option.id === activeUsageTab) ?? {
    id: activeUsageTab,
    label: isUsageProviderId(activeUsageTab)
      ? usageProviderTabLabel(activeUsageTab)
      : activeUsageTab === 'grok'
        ? translate('auto.components.stats.StatsPane.grokUsageTab', 'Grok')
        : OVERVIEW_TAB_LABEL()
  }

  useEffect(() => {
    recordFeatureInteraction('usage-tracking')
    void fetchStatsSummary()
    void fetchUsageProviderCatalog()
  }, [fetchStatsSummary, fetchUsageProviderCatalog, recordFeatureInteraction])

  return (
    <div className="space-y-5">
      {summary ? (
        <div className="space-y-3">
          {summary.totalAgentsSpawned === 0 && summary.totalPRsCreated === 0 ? (
            <div className="flex min-h-[8rem] items-center justify-center rounded-lg border border-dashed border-border/60 bg-card/30 text-sm text-muted-foreground">
              {translate(
                'auto.components.stats.StatsPane.73ed07859c',
                'Start your first agent to begin tracking'
              )}
            </div>
          ) : (
            <>
              <div className="grid grid-cols-3 gap-3">
                <StatCard
                  label={translate('auto.components.stats.StatsPane.9dbec9e675', 'Agents spawned')}
                  value={summary.totalAgentsSpawned.toLocaleString()}
                  icon={<Bot className="size-4" />}
                />
                <StatCard
                  label={translate(
                    'auto.components.stats.StatsPane.1c96f433e2',
                    'Time agents worked'
                  )}
                  value={formatDuration(summary.totalAgentTimeMs)}
                  icon={<Clock className="size-4" />}
                />
                <StatCard
                  label={translate('auto.components.stats.StatsPane.a58aba506f', 'PRs created')}
                  value={summary.totalPRsCreated.toLocaleString()}
                  icon={<GitPullRequest className="size-4" />}
                />
              </div>
              {formatTrackingSince(summary.firstEventAt) && (
                <p className="px-1 text-xs text-muted-foreground">
                  {formatTrackingSince(summary.firstEventAt)}
                </p>
              )}
            </>
          )}
        </div>
      ) : null}

      <div className="space-y-4">
        <div className="flex items-center justify-between gap-3">
          <h3 className="text-sm font-semibold text-foreground">
            {translate('auto.components.stats.StatsPane.c79f073d4c', 'Usage Analytics')}
          </h3>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="usage-provider-select"
                aria-label={translate(
                  'auto.components.stats.StatsPane.42d3e0bdf7',
                  'Usage analytics provider: {{value0}}',
                  { value0: activeUsageOption.label }
                )}
                className="min-w-36 justify-between"
              >
                <span className="flex min-w-0 items-center gap-2">
                  <UsageAnalyticsOptionIcon tab={activeUsageOption.id} />
                  <span className="truncate">{activeUsageOption.label}</span>
                </span>
                <ChevronDown className="ml-1 size-3.5 text-muted-foreground" aria-hidden />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-44">
              {usageTabOptions.map((option) => (
                <DropdownMenuItem key={option.id} onSelect={() => setActiveUsageTab(option.id)}>
                  <span className="flex min-w-0 items-center gap-2">
                    <UsageAnalyticsOptionIcon tab={option.id} />
                    <span className="truncate">{option.label}</span>
                  </span>
                  <Check
                    className={`ml-auto size-3.5 ${
                      activeUsageTab === option.id ? 'opacity-100' : 'opacity-0'
                    }`}
                    aria-hidden
                  />
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>

        {/* Why: the Stats section lives inside the scroll-tracked settings page. Keeping only the
            active panel mounted avoids hidden tab-content layout/focus churn that produced a visible
            vertical jitter below the usage card when switching disabled providers. */}
        {usageProviderCatalogError ? (
          <p className="px-1 text-xs text-destructive">
            {translate(
              'auto.components.stats.StatsPane.catalogUnavailable',
              'Provider list unavailable — usage sources are unknown right now, not empty.'
            )}
          </p>
        ) : null}
        <div>
          <ActiveUsagePanel
            tab={activeUsageTab}
            selection={overviewSelection}
            onSelectionChange={setOverviewSelection}
          />
        </div>
      </div>
    </div>
  )
}
