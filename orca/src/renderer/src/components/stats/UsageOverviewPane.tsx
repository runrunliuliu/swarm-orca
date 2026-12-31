import { useEffect, useRef, useState } from 'react'
import { CalendarDays, Check, Coins, DatabaseZap, Sparkles } from 'lucide-react'
import { useAppStore } from '../../store'
import { readUsageOverview } from '../../store/slices/usage-provider-slices'
import { Button } from '../ui/button'
import { StatCard } from './StatCard'
import { UsageDailyTrendChart } from './UsageDailyTrendChart'
import { bestDayOf, getRecentUsageDays, withWindowIntensity } from './usage-overview-daily-series'
import { buildUsageOverview, formatOverviewCost, formatUsageTokens } from './usage-overview-model'
import {
  DailyIntensityGrid,
  ProviderUsageRow,
  TokenMixBar,
  providerStatusLabel
} from './usage-overview-sections'
import type { TaskWorkbenchCompletedIssuesAnswer } from '../../../../shared/task-workbench-completed-issues-types'
import { completedIssuesView } from './usage-completed-issues'
import type { OverviewSelection, UsageProviderId } from './usage-overview-types'
import { catalogEntryFor, orderedProviderIds } from './usage-provider-tabs'
import { getIntlLocale, translate } from '@/i18n/i18n'

type Props = {
  selection: OverviewSelection
  onSelectionChange: (selection: OverviewSelection) => void
}

const ISSUES_UNAVAILABLE: TaskWorkbenchCompletedIssuesAnswer = {
  state: 'unavailable',
  reason: 'invoke_failed'
}

function readCompletedIssues(): Promise<TaskWorkbenchCompletedIssuesAnswer> {
  try {
    return window.api.taskWorkbench.completedIssues().catch(() => ISSUES_UNAVAILABLE)
  } catch {
    return Promise.resolve(ISSUES_UNAVAILABLE)
  }
}

export function UsageOverviewPane({ selection, onSelectionChange }: Props): React.JSX.Element {
  const generation = useRef(0)
  const [request, setRequest] = useState<{
    mode?: UsageProviderId | 'force'
    selection?: OverviewSelection
  }>({})
  const [result, setResult] = useState<{
    selection: OverviewSelection
    input: Awaited<ReturnType<typeof readUsageOverview>>
  } | null>(null)
  const [issuesAnswer, setIssuesAnswer] = useState<TaskWorkbenchCompletedIssuesAnswer | null>(null)
  const [choosing, setChoosing] = useState(false)
  const [selected, setSelected] = useState<UsageProviderId | null>(null)
  const [enabling, setEnabling] = useState(false)
  const catalog = useAppStore((state) => state.usageProviderCatalog)
  const catalogError = useAppStore((state) => state.usageProviderCatalogError)
  const fetchUsageProviderCatalog = useAppStore((state) => state.fetchUsageProviderCatalog)
  const enableUsageProvider = useAppStore((state) => state.enableUsageProvider)
  const recordFeatureInteraction = useAppStore((state) => state.recordFeatureInteraction)

  useEffect(() => {
    if (!catalog && !catalogError) {
      void fetchUsageProviderCatalog()
    }
  }, [catalog, catalogError, fetchUsageProviderCatalog])

  useEffect(() => {
    let mounted = true
    const id = ++generation.current
    const mode = request.selection === selection ? request.mode : undefined
    const publish = (input: Awaited<ReturnType<typeof readUsageOverview>>) => {
      if (mounted && id === generation.current) {
        setResult({ selection, input })
      }
    }
    async function load() {
      const [input, issues] = await Promise.all([
        readUsageOverview(selection, mode),
        readCompletedIssues()
      ])
      if (!mounted || id !== generation.current) {
        return
      }
      setIssuesAnswer(issues)
      publish(input)
      if (
        !mode &&
        Object.values(input).some(
          (source) => source.scanState?.enabled && !source.scanState.lastScanError
        )
      ) {
        publish(await readUsageOverview(selection, 'stale'))
      }
    }
    void load()
    return () => {
      mounted = false
    }
  }, [selection, request])

  // The catalog decides which sources exist for this build, and the totals come from that same
  // list: a source without a row could not be explained in the number above the rows.
  const overview =
    result?.selection === selection
      ? buildUsageOverview(result.input, orderedProviderIds(catalog))
      : null
  // Catalog order decides what the overview lists. A source the catalog has not listed is not
  // shown, and a `null` catalog (not loaded / failed) falls back to this build's own ids while
  // the unknown-list note above says the membership is unverified.
  const providers = orderedProviderIds(catalog).flatMap((id) => {
    const row = overview?.providers.find((provider) => provider.id === id)
    return row ? [row] : []
  })
  const visible = providers.filter(
    (p) => p.enabled || p.hasData || p.status === 'failed' || p.status === 'loading'
  )
  // Every enabled source that is missing from the totals — failed, still scanning, or waiting for
  // its first scan — so the number above the rows never claims a coverage it does not have.
  const incomplete = providers.filter(
    (p) => overview?.incompleteProviderIds.includes(p.id) ?? false
  )
  // The grid shows a fixed window of days; its colours and its "best day" badge come from that
  // window, not from the whole selected range.
  const windowDays = selection.range === 'all' ? 42 : Number.parseInt(selection.range, 10)
  const recentDays = overview
    ? withWindowIntensity(getRecentUsageDays(overview.daily, windowDays))
    : []
  const detectionOf = (id: UsageProviderId) => catalogEntryFor(catalog, id)?.detection ?? null
  const detectedNames = providers
    .filter((provider) => detectionOf(provider.id) === 'detected')
    .map((provider) => provider.label)
  const firstRun = overview !== null && !overview.hasAnyEnabledProvider && !overview.hasAnyData

  const confirm = async (): Promise<void> => {
    if (!selected || enabling || providers.find((p) => p.id === selected)?.status !== 'disabled') {
      return
    }
    setEnabling(true)
    try {
      recordFeatureInteraction('usage-tracking')
      await enableUsageProvider(selected)
      setChoosing(false)
      setSelected(null)
      setRequest({})
    } finally {
      setEnabling(false)
    }
  }
  const scopeLabels = {
    orca: translate('auto.components.stats.UsageOverviewPane.orca', 'Orca sessions'),
    all: translate('auto.components.stats.UsageOverviewPane.local', 'All local sessions')
  }
  const rangeLabels = {
    '7d': translate('auto.components.stats.UsageOverviewPane.week', 'Last 7 days'),
    '30d': translate('auto.components.stats.UsageOverviewPane.month', 'Last 30 days'),
    '90d': translate('auto.components.stats.UsageOverviewPane.quarter', 'Last 90 days'),
    all: translate('auto.components.stats.UsageOverviewPane.all', 'All time')
  }
  // Why one table: the picker must not restate provider order or membership, so it reuses the
  // catalog order the rows above already came from.
  const detectionLabels = {
    detected: translate('auto.components.stats.UsageOverviewPane.detected', 'Detected locally'),
    not_detected: translate(
      'auto.components.stats.UsageOverviewPane.notDetected',
      'Not detected locally'
    ),
    unknown: translate('auto.components.stats.UsageOverviewPane.unknown', 'Detection unknown')
  } as const

  const entryControls = (
    <>
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          variant="outline"
          aria-expanded={choosing}
          onClick={() => {
            setChoosing(!choosing)
            setSelected(null)
          }}
        >
          {providers.some((p) => p.enabled || p.hasData)
            ? translate('auto.components.stats.UsageOverviewPane.manage', 'Manage providers')
            : translate('auto.components.stats.UsageOverviewPane.choose', 'Choose provider')}
        </Button>
        {overview?.hasAnyEnabledProvider && (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => setRequest({ selection, mode: 'force' })}
          >
            {translate('auto.components.stats.UsageOverviewPane.ca6bc5fded', 'Refresh')}
          </Button>
        )}
      </div>
      {choosing && (
        <div className="flex flex-wrap items-center gap-2">
          {providers.map((p) => (
            <Button
              key={p.id}
              size="sm"
              variant={selected === p.id ? 'secondary' : 'outline'}
              aria-pressed={selected === p.id}
              disabled={p.status !== 'disabled' || enabling}
              onClick={() => setSelected(p.id)}
            >
              {p.label} · {detectionLabels[detectionOf(p.id) ?? 'unknown']} ·{' '}
              {providerStatusLabel(p.status)}
            </Button>
          ))}
          <Button size="sm" disabled={!selected || enabling} onClick={() => void confirm()}>
            {translate(
              'auto.components.stats.UsageOverviewPane.confirm',
              'Enable selected provider'
            )}
          </Button>
        </div>
      )}
    </>
  )

  return (
    <div className="space-y-4" data-testid="usage-overview-pane">
      <section className="space-y-3 rounded-lg border border-border/60 bg-card/30 p-4">
        <h3 className="text-sm font-semibold text-foreground">
          {translate('auto.components.stats.UsageOverviewPane.c760c481c5', 'Usage Overview')}
        </h3>
        <p className="text-sm text-muted-foreground">
          {translate(
            'auto.components.stats.UsageOverviewPane.source',
            'Orca records activity cards automatically in its event ledger. Token usage comes from local logs. Scanning is off until you enable each provider.'
          )}
        </p>
        {catalogError ? (
          <p className="text-xs text-muted-foreground">
            {translate(
              'auto.components.stats.UsageOverviewPane.catalogUnavailable',
              'Provider list unavailable — the supported sources are unknown right now, not empty.'
            )}
          </p>
        ) : null}
        {firstRun ? (
          <div className="rounded-lg border border-dashed border-border/60 bg-card/30 px-4 py-5">
            <h4 className="text-sm font-semibold text-foreground">
              {translate(
                'auto.components.stats.UsageOverviewPane.firstRunTitle',
                'Usage scanning is off'
              )}
            </h4>
            <p className="mt-1 text-sm text-muted-foreground">
              {translate(
                'auto.components.stats.UsageOverviewPane.firstRunBody',
                'Choose a provider and Orca will scan that source’s local logs.'
              )}
            </p>
            {detectedNames.length > 0 ? (
              <p className="mt-1 text-xs text-muted-foreground">
                {translate(
                  'auto.components.stats.UsageOverviewPane.detectedHint',
                  'Detected on this machine: {{names}}',
                  { names: detectedNames.join(', ') }
                )}
              </p>
            ) : null}
            <div className="mt-3 space-y-2">{entryControls}</div>
          </div>
        ) : (
          <div className="space-y-2">{entryControls}</div>
        )}
        <div className="flex flex-wrap gap-2">
          {(['orca', 'all'] as const).map((scope) => {
            const active = scope === selection.scope
            return (
              <Button
                size="xs"
                variant={active ? 'default' : 'outline'}
                key={scope}
                aria-pressed={active}
                onClick={() => onSelectionChange({ ...selection, scope })}
              >
                {active ? <Check className="size-3" aria-hidden /> : null}
                {scopeLabels[scope]}
              </Button>
            )
          })}
        </div>
        <div className="flex flex-wrap gap-2">
          {(['7d', '30d', '90d', 'all'] as const).map((range) => {
            const active = range === selection.range
            return (
              <Button
                size="xs"
                variant={active ? 'default' : 'outline'}
                key={range}
                aria-pressed={active}
                onClick={() => onSelectionChange({ ...selection, range })}
              >
                {active ? <Check className="size-3" aria-hidden /> : null}
                {rangeLabels[range]}
              </Button>
            )
          })}
        </div>
        <p className="text-xs text-muted-foreground">
          {!overview
            ? translate('auto.components.stats.UsageOverviewPane.loading', 'Loading…')
            : overview.lastUpdatedAt === null
              ? translate('auto.components.stats.UsageOverviewPane.never', 'Not scanned yet')
              : translate('auto.components.stats.UsageOverviewPane.updated', 'Updated {{time}}', {
                  time: new Date(overview.lastUpdatedAt).toLocaleString(getIntlLocale())
                })}
        </p>
        {overview && !visible.length && (
          <p>{translate('auto.components.stats.UsageOverviewPane.disabled', 'Not enabled')}</p>
        )}
        {incomplete.length > 0 && overview?.hasAnyData && (
          <p>
            {translate(
              'auto.components.stats.UsageOverviewPane.partial',
              'Partial total · not included: {{names}}',
              { names: incomplete.map((p) => p.label).join(', ') }
            )}
          </p>
        )}
        {overview?.hasPartialCache && (
          <p>
            {translate(
              'auto.components.stats.UsageOverviewPane.cachePartial',
              'Partial cache share · some providers do not report cache token breakdown'
            )}
          </p>
        )}
        {overview && overview.totalTokens !== null && (
          <>
            <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-4">
              <StatCard
                label={translate(
                  'auto.components.stats.UsageOverviewPane.3887b94ce5',
                  'Total tokens'
                )}
                value={formatUsageTokens(overview.totalTokens)}
                icon={<Sparkles className="size-4" />}
              />
              <StatCard
                label={translate('auto.components.stats.UsageOverviewPane.0eaf937335', 'Est. cost')}
                value={formatOverviewCost(overview)}
                icon={<Coins className="size-4" />}
              />
              <StatCard
                label={translate(
                  'auto.components.stats.UsageOverviewPane.327603fe8b',
                  'Active days'
                )}
                value={overview.activeDays?.toLocaleString(getIntlLocale()) ?? '—'}
                icon={<CalendarDays className="size-4" />}
              />
              <StatCard
                label={translate(
                  'auto.components.stats.UsageOverviewPane.70f36452d4',
                  'Cache share'
                )}
                value={
                  overview.cacheShare === null
                    ? '—'
                    : new Intl.NumberFormat(getIntlLocale(), { style: 'percent' }).format(
                        overview.cacheShare
                      )
                }
                icon={<DatabaseZap className="size-4" />}
              />
            </div>
            <UsageDailyTrendChart
              days={recentDays}
              providers={providers}
              completedIssues={completedIssuesView(issuesAnswer)}
            />
            <div className="grid gap-4 xl:grid-cols-[minmax(0,1.2fr)_minmax(0,0.8fr)]">
              <DailyIntensityGrid days={recentDays} bestDay={bestDayOf(recentDays)} />
              <TokenMixBar overview={overview} />
            </div>
          </>
        )}
      </section>
      <section className="grid gap-3 xl:grid-cols-2">
        {visible.map((p) => (
          <ProviderUsageRow
            key={p.id}
            provider={p}
            totalTokens={overview?.totalTokens ?? 0}
            onRetry={() => setRequest({ selection, mode: p.id })}
          />
        ))}
      </section>
    </div>
  )
}
