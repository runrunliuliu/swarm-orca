import { useEffect } from 'react'
import { Activity, Brain, Coins, DatabaseZap, FolderKanban, Sparkles, Upload } from 'lucide-react'
import type {
  PiUsageCostSource,
  PiUsageRange,
  PiUsageScope
} from '../../../../shared/pi-usage-types'
import { usageIdentityDetail } from './usage-identity-detail'
import { useAppStore } from '../../store'
import { ClaudeUsageDailyChart } from './ClaudeUsageDailyChart'
import { ClaudeUsageLoadingState } from './ClaudeUsageLoadingState'
import { StatCard } from './StatCard'
import { UsageBreakdownSection } from './UsageBreakdownSection'
import { UsageTrackingPaneShell, UsageFilterRadioGroup } from './UsageTrackingPaneShell'
import { UsageRecentSessionsTable } from './UsageRecentSessionsTable'
import { formatCost, formatTokens } from './usage-formatters'
import { getIntlLocale, translate } from '@/i18n/i18n'

const RANGE_OPTIONS: PiUsageRange[] = ['7d', '30d', '90d', 'all']
const SCOPE_OPTIONS: { value: PiUsageScope; label: string }[] = [
  {
    value: 'orca',
    get label() {
      return translate('auto.components.stats.PiUsagePane.scopeOrca', 'Orca worktrees only')
    }
  },
  {
    value: 'all',
    get label() {
      return translate('auto.components.stats.PiUsagePane.scopeAll', 'All local pi usage')
    }
  }
]
const RANGE_LABELS: Record<PiUsageRange, string> = {
  get '7d'() {
    return translate('auto.components.stats.PiUsagePane.rangeLast7Days', 'Last 7 days')
  },
  get '30d'() {
    return translate('auto.components.stats.PiUsagePane.rangeLast30Days', 'Last 30 days')
  },
  get '90d'() {
    return translate('auto.components.stats.PiUsagePane.rangeLast90Days', 'Last 90 days')
  },
  get all() {
    return translate('auto.components.stats.PiUsagePane.rangeAllTime', 'All time')
  }
}

/**
 * Where pi's money figure came from. pi prices every turn from its own model store, so the
 * usual state is `estimated` — a *complete* total, not a partial one. Only `unknown`/a
 * partially priced snapshot withholds an amount, and that is stated instead of showing 0.
 */
export function piCostSourceLabel(source: PiUsageCostSource | null): string {
  switch (source) {
    case 'provider':
      return translate(
        'auto.components.stats.PiUsagePane.costSourceProvider',
        'prices reported by the provider'
      )
    case 'estimated':
      return translate(
        'auto.components.stats.PiUsagePane.costSourceEstimated',
        'prices estimated from pi model list'
      )
    case 'mixed':
      return translate(
        'auto.components.stats.PiUsagePane.costSourceMixed',
        'some prices reported, some estimated'
      )
    case 'unknown':
      return translate('auto.components.stats.PiUsagePane.costSourceUnknown', 'no price recorded')
    case null:
      return translate(
        'auto.components.stats.PiUsagePane.costSourceUnavailable',
        'price source unknown'
      )
  }
}

/**
 * The updated-at line and an unrecorded amount, both localized: the shared
 * `formatUpdatedAt`/`formatCost` helpers return hardcoded English (`Updated …`,
 * `Not scanned yet`, `n/a`), which a Chinese UI must not show.
 */
function formatUpdatedAtLabel(timestamp: number | null): string {
  if (!timestamp) {
    return translate('auto.components.stats.PiUsagePane.neverScanned', 'Not scanned yet')
  }
  return translate('auto.components.stats.PiUsagePane.updatedAt', 'Updated {{time}}', {
    time: new Date(timestamp).toLocaleString(getIntlLocale())
  })
}

function formatCostLabel(value: number | null): string {
  return value === null
    ? translate('auto.components.stats.PiUsagePane.costNotRecorded', '—')
    : formatCost(value)
}

export function PiUsagePane(): React.JSX.Element {
  const scanState = useAppStore((state) => state.piUsageScanState)
  const summary = useAppStore((state) => state.piUsageSummary)
  const daily = useAppStore((state) => state.piUsageDaily)
  const modelBreakdown = useAppStore((state) => state.piUsageModelBreakdown)
  const projectBreakdown = useAppStore((state) => state.piUsageProjectBreakdown)
  const recentSessions = useAppStore((state) => state.piUsageRecentSessions)
  const scope = useAppStore((state) => state.piUsageScope)
  const range = useAppStore((state) => state.piUsageRange)
  const fetchPiUsage = useAppStore((state) => state.fetchPiUsage)
  const setPiUsageEnabled = useAppStore((state) => state.setPiUsageEnabled)
  const refreshPiUsage = useAppStore((state) => state.refreshPiUsage)
  const setPiUsageScope = useAppStore((state) => state.setPiUsageScope)
  const setPiUsageRange = useAppStore((state) => state.setPiUsageRange)
  const recordFeatureInteraction = useAppStore((state) => state.recordFeatureInteraction)

  useEffect(() => {
    void fetchPiUsage()
  }, [fetchPiUsage])

  const handleSetEnabled = (enabled: boolean): void => {
    recordFeatureInteraction('usage-tracking')
    void setPiUsageEnabled(enabled)
  }

  const title = translate('auto.components.stats.PiUsagePane.title', 'pi Usage Tracking')
  const enableLabel = translate(
    'auto.components.stats.PiUsagePane.enable',
    'Enable pi usage analytics'
  )

  if (!scanState?.enabled) {
    return (
      <UsageTrackingPaneShell
        enabled={false}
        title={title}
        disabledDescription={translate(
          'auto.components.stats.PiUsagePane.disabledDescription',
          'Reads local pi session logs to show token, model, and session stats.'
        )}
        enableLabel={enableLabel}
        onEnabledChange={handleSetEnabled}
      />
    )
  }

  if (!summary && (scanState.isScanning || scanState.lastScanCompletedAt === null)) {
    return (
      <ClaudeUsageLoadingState
        title={title}
        summaryCardCount={6}
        summaryGridClassName="md:grid-cols-3"
      />
    )
  }

  const hasAnyData = summary?.hasAnyPiData ?? scanState.hasAnyPiData
  const costLabel = translate('auto.components.stats.PiUsagePane.costLabel', 'Recorded cost')
  const costCardLabel =
    summary?.hasUnpricedModels && summary.estimatedCostUsd !== null
      ? `${costLabel} ${translate('auto.components.stats.PiUsagePane.costExcludesUnpriced', '• excludes unpriced turns')}`
      : costLabel
  const costSourceNote = summary
    ? translate('auto.components.stats.PiUsagePane.costSourceNote', 'Cost source: {{value0}}', {
        value0: piCostSourceLabel(summary.costSource)
      })
    : null

  return (
    <UsageTrackingPaneShell
      enabled
      title={title}
      status={
        <>
          {formatUpdatedAtLabel(scanState.lastScanCompletedAt)}
          {scanState.lastScanError
            ? translate('auto.components.stats.PiUsagePane.lastScanError', ' • Last scan error: {{value0}}', {
                value0: scanState.lastScanError
              })
            : ''}
        </>
      }
      isRefreshing={scanState.isScanning}
      hasData={hasAnyData}
      enableLabel={enableLabel}
      optionsLabel={translate('auto.components.stats.PiUsagePane.optionsLabel', 'pi usage options')}
      filtersLabel={translate('auto.components.stats.PiUsagePane.filtersLabel', 'Filters')}
      refreshAriaLabel={translate('auto.components.stats.PiUsagePane.refreshAriaLabel', 'Refresh pi usage')}
      refreshLabel={translate('auto.components.stats.PiUsagePane.refreshLabel', 'Refresh')}
      filterSections={[
        <UsageFilterRadioGroup
          key="scope"
          label={translate('auto.components.stats.PiUsagePane.scopeLabel', 'Scope')}
          value={scope}
          options={SCOPE_OPTIONS}
          onValueChange={(value) => void setPiUsageScope(value)}
        />,
        <UsageFilterRadioGroup
          key="range"
          label={translate('auto.components.stats.PiUsagePane.rangeLabel', 'Range')}
          value={range}
          options={RANGE_OPTIONS.map((value) => ({ value, label: RANGE_LABELS[value] }))}
          onValueChange={(value) => void setPiUsageRange(value)}
        />
      ]}
      selectionSummary={
        <>
          {SCOPE_OPTIONS.find((option) => option.value === scope)?.label} • {RANGE_LABELS[range]}
        </>
      }
      emptyMessage={translate(
        'auto.components.stats.PiUsagePane.emptyMessage',
        'No local pi usage found yet for this scope.'
      )}
      onEnabledChange={handleSetEnabled}
      onRefresh={() => void refreshPiUsage()}
    >
      <>
        <div className="grid gap-3 md:grid-cols-3">
          <StatCard
            label={translate('auto.components.stats.PiUsagePane.inputTokens', 'Input tokens')}
            value={formatTokens(summary?.inputTokens ?? 0)}
            icon={<Sparkles className="size-4" />}
          />
          <StatCard
            label={translate('auto.components.stats.PiUsagePane.outputTokens', 'Output tokens')}
            value={formatTokens(summary?.outputTokens ?? 0)}
            icon={<Activity className="size-4" />}
          />
          <StatCard
            label={translate('auto.components.stats.PiUsagePane.cacheRead', 'Cache read')}
            value={formatTokens(summary?.cacheReadTokens ?? 0)}
            icon={<DatabaseZap className="size-4" />}
          />
          <StatCard
            label={translate('auto.components.stats.PiUsagePane.cacheWrite', 'Cache write')}
            value={formatTokens(summary?.cacheWriteTokens ?? 0)}
            icon={<Upload className="size-4" />}
          />
          <StatCard
            label={translate('auto.components.stats.PiUsagePane.reasoningOutput', 'Reasoning output')}
            value={formatTokens(summary?.reasoningOutputTokens ?? 0)}
            icon={<Brain className="size-4" />}
          />
          <StatCard
            label={translate('auto.components.stats.PiUsagePane.sessionsTurns', 'Sessions / Turns')}
            value={`${(summary?.sessions ?? 0).toLocaleString()} / ${(summary?.turns ?? 0).toLocaleString()}`}
            icon={<FolderKanban className="size-4" />}
          />
          <StatCard
            label={costCardLabel}
            value={formatCostLabel(summary?.estimatedCostUsd ?? null)}
            icon={<Coins className="size-4" />}
          />
        </div>
        {costSourceNote ? (
          <p className="px-1 text-xs text-muted-foreground">{costSourceNote}</p>
        ) : null}

        <ClaudeUsageDailyChart daily={daily} />

        <div className="grid gap-4 xl:grid-cols-2">
          <UsageBreakdownSection
            title={translate('auto.components.stats.PiUsagePane.byModel', 'By model')}
            topLabel={translate('auto.components.stats.PiUsagePane.topModel', 'Top model:')}
            topValue={summary?.topModel}
            rows={modelBreakdown.map((row) => ({
              key: row.key,
              label: row.label,
              tokens: row.totalTokens,
              sessions: row.sessions,
              eventsOrTurns: row.turns,
              hasInferredPricing: row.costSource === 'estimated',
              estimatedCostUsd: row.estimatedCostUsd,
              detail: usageIdentityDetail(row)
            }))}
            eventsOrTurns="turns"
          />
          <UsageBreakdownSection
            title={translate('auto.components.stats.PiUsagePane.byProject', 'By project')}
            topLabel={translate('auto.components.stats.PiUsagePane.topProject', 'Top project:')}
            topValue={summary?.topProject}
            rows={projectBreakdown.map((row) => ({
              key: row.key,
              label: row.label,
              tokens: row.totalTokens,
              sessions: row.sessions,
              eventsOrTurns: row.turns,
              hasInferredPricing: row.costSource === 'estimated',
              estimatedCostUsd: row.estimatedCostUsd
            }))}
            eventsOrTurns="turns"
          />
        </div>

        <UsageRecentSessionsTable
          title={translate('auto.components.stats.PiUsagePane.recentSessions', 'Recent sessions')}
          description={translate(
            'auto.components.stats.PiUsagePane.recentSessionsDescription',
            'Most recent local pi sessions in this scope.'
          )}
          headings={[
            translate('auto.components.stats.PiUsagePane.headingLastActive', 'Last active'),
            translate('auto.components.stats.PiUsagePane.headingProject', 'Project'),
            translate('auto.components.stats.PiUsagePane.headingModel', 'Model'),
            translate('auto.components.stats.PiUsagePane.headingTurns', 'Turns'),
            translate('auto.components.stats.PiUsagePane.headingInput', 'Input'),
            translate('auto.components.stats.PiUsagePane.headingOutput', 'Output'),
            translate('auto.components.stats.PiUsagePane.headingTotal', 'Total')
          ]}
          unknownModel={translate('auto.components.stats.PiUsagePane.unknownModel', 'Unknown')}
          rows={recentSessions}
          getActivity={(row) => row.turns}
          getTrailingTokens={(row) => row.totalTokens}
        />
      </>
    </UsageTrackingPaneShell>
  )
}
