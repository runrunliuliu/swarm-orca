import { useEffect } from 'react'
import { Activity, Brain, Coins, DatabaseZap, FolderKanban, Sparkles, Upload } from 'lucide-react'
import type {
  AntigravityUsageCostSource,
  AntigravityUsageRange,
  AntigravityUsageScope
} from '../../../../shared/antigravity-usage-types'
import { useAppStore } from '../../store'
import { ClaudeUsageDailyChart } from './ClaudeUsageDailyChart'
import { ClaudeUsageLoadingState } from './ClaudeUsageLoadingState'
import { StatCard } from './StatCard'
import { UsageBreakdownSection } from './UsageBreakdownSection'
import { usageIdentityDetail } from './usage-identity-detail'
import { UsageTrackingPaneShell, UsageFilterRadioGroup } from './UsageTrackingPaneShell'
import { UsageRecentSessionsTable } from './UsageRecentSessionsTable'
import { formatCost, formatTokens } from './usage-formatters'
import { getIntlLocale, translate } from '@/i18n/i18n'

const RANGE_OPTIONS: AntigravityUsageRange[] = ['7d', '30d', '90d', 'all']
const SCOPE_OPTIONS: { value: AntigravityUsageScope; label: string }[] = [
  {
    value: 'orca',
    get label() {
      return translate(
        'auto.components.stats.AntigravityUsagePane.scopeOrca',
        'Orca worktrees only'
      )
    }
  },
  {
    value: 'all',
    get label() {
      return translate(
        'auto.components.stats.AntigravityUsagePane.scopeAll',
        'All local Antigravity usage'
      )
    }
  }
]
const RANGE_LABELS: Record<AntigravityUsageRange, string> = {
  get '7d'() {
    return translate('auto.components.stats.AntigravityUsagePane.rangeLast7Days', 'Last 7 days')
  },
  get '30d'() {
    return translate('auto.components.stats.AntigravityUsagePane.rangeLast30Days', 'Last 30 days')
  },
  get '90d'() {
    return translate('auto.components.stats.AntigravityUsagePane.rangeLast90Days', 'Last 90 days')
  },
  get all() {
    return translate('auto.components.stats.AntigravityUsagePane.rangeAllTime', 'All time')
  }
}

/**
 * Antigravity records no money for the models this build has seen (`model_cost` absent from
 * every generation), so the honest default is `unknown` — tokens are still counted, and the
 * amount is withheld rather than shown as 0.
 */
export function antigravityCostSourceLabel(
  source: AntigravityUsageCostSource | null
): string {
  switch (source) {
    case 'provider':
      return translate(
        'auto.components.stats.AntigravityUsagePane.costSourceProvider',
        'prices reported by the CLI'
      )
    case 'mixed':
      return translate(
        'auto.components.stats.AntigravityUsagePane.costSourceMixed',
        'some generations priced'
      )
    case 'unknown':
      return translate(
        'auto.components.stats.AntigravityUsagePane.costSourceUnknown',
        'no price recorded'
      )
    case null:
      return translate(
        'auto.components.stats.AntigravityUsagePane.costSourceUnavailable',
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
    return translate('auto.components.stats.AntigravityUsagePane.neverScanned', 'Not scanned yet')
  }
  return translate('auto.components.stats.AntigravityUsagePane.updatedAt', 'Updated {{time}}', {
    time: new Date(timestamp).toLocaleString(getIntlLocale())
  })
}

function formatCostLabel(value: number | null): string {
  return value === null
    ? translate('auto.components.stats.AntigravityUsagePane.costNotRecorded', '—')
    : formatCost(value)
}

export function AntigravityUsagePane(): React.JSX.Element {
  const scanState = useAppStore((state) => state.antigravityUsageScanState)
  const summary = useAppStore((state) => state.antigravityUsageSummary)
  const daily = useAppStore((state) => state.antigravityUsageDaily)
  const modelBreakdown = useAppStore((state) => state.antigravityUsageModelBreakdown)
  const projectBreakdown = useAppStore((state) => state.antigravityUsageProjectBreakdown)
  const recentSessions = useAppStore((state) => state.antigravityUsageRecentSessions)
  const scope = useAppStore((state) => state.antigravityUsageScope)
  const range = useAppStore((state) => state.antigravityUsageRange)
  const fetchAntigravityUsage = useAppStore((state) => state.fetchAntigravityUsage)
  const setAntigravityUsageEnabled = useAppStore((state) => state.setAntigravityUsageEnabled)
  const refreshAntigravityUsage = useAppStore((state) => state.refreshAntigravityUsage)
  const setAntigravityUsageScope = useAppStore((state) => state.setAntigravityUsageScope)
  const setAntigravityUsageRange = useAppStore((state) => state.setAntigravityUsageRange)
  const recordFeatureInteraction = useAppStore((state) => state.recordFeatureInteraction)

  useEffect(() => {
    void fetchAntigravityUsage()
  }, [fetchAntigravityUsage])

  const handleSetEnabled = (enabled: boolean): void => {
    recordFeatureInteraction('usage-tracking')
    void setAntigravityUsageEnabled(enabled)
  }

  const title = translate(
    'auto.components.stats.AntigravityUsagePane.title',
    'Antigravity Usage Tracking'
  )
  const enableLabel = translate(
    'auto.components.stats.AntigravityUsagePane.enable',
    'Enable Antigravity usage analytics'
  )

  if (!scanState?.enabled) {
    return (
      <UsageTrackingPaneShell
        enabled={false}
        title={title}
        disabledDescription={translate(
          'auto.components.stats.AntigravityUsagePane.disabledDescription',
          'Reads the Antigravity CLI conversation databases to show token, model, and session stats.'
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
        summaryCardCount={7}
        summaryGridClassName="md:grid-cols-3"
      />
    )
  }

  const hasAnyData = summary?.hasAnyAntigravityData ?? scanState.hasAnyAntigravityData
  const costLabel = translate(
    'auto.components.stats.AntigravityUsagePane.costLabel',
    'Recorded cost'
  )
  const costCardLabel =
    summary?.hasUnpricedModels && summary.estimatedCostUsd !== null
      ? `${costLabel} ${translate('auto.components.stats.AntigravityUsagePane.costExcludesUnpriced', '• excludes unpriced generations')}`
      : costLabel
  const costSourceNote = summary
    ? translate(
        'auto.components.stats.AntigravityUsagePane.costSourceNote',
        'Cost source: {{value0}}',
        { value0: antigravityCostSourceLabel(summary.costSource) }
      )
    : null

  return (
    <UsageTrackingPaneShell
      enabled
      title={title}
      status={
        <>
          {formatUpdatedAtLabel(scanState.lastScanCompletedAt)}
          {scanState.lastScanError
            ? translate(
                'auto.components.stats.AntigravityUsagePane.lastScanError',
                ' • Last scan error: {{value0}}',
                { value0: scanState.lastScanError }
              )
            : ''}
        </>
      }
      isRefreshing={scanState.isScanning}
      hasData={hasAnyData}
      enableLabel={enableLabel}
      optionsLabel={translate(
        'auto.components.stats.AntigravityUsagePane.optionsLabel',
        'Antigravity usage options'
      )}
      filtersLabel={translate(
        'auto.components.stats.AntigravityUsagePane.filtersLabel',
        'Filters'
      )}
      refreshAriaLabel={translate(
        'auto.components.stats.AntigravityUsagePane.refreshAriaLabel',
        'Refresh Antigravity usage'
      )}
      refreshLabel={translate('auto.components.stats.AntigravityUsagePane.refreshLabel', 'Refresh')}
      filterSections={[
        <UsageFilterRadioGroup
          key="scope"
          label={translate('auto.components.stats.AntigravityUsagePane.scopeLabel', 'Scope')}
          value={scope}
          options={SCOPE_OPTIONS}
          onValueChange={(value) => void setAntigravityUsageScope(value)}
        />,
        <UsageFilterRadioGroup
          key="range"
          label={translate('auto.components.stats.AntigravityUsagePane.rangeLabel', 'Range')}
          value={range}
          options={RANGE_OPTIONS.map((value) => ({ value, label: RANGE_LABELS[value] }))}
          onValueChange={(value) => void setAntigravityUsageRange(value)}
        />
      ]}
      selectionSummary={
        <>
          {SCOPE_OPTIONS.find((option) => option.value === scope)?.label} • {RANGE_LABELS[range]}
        </>
      }
      emptyMessage={translate(
        'auto.components.stats.AntigravityUsagePane.emptyMessage',
        'No local Antigravity usage found yet for this scope.'
      )}
      onEnabledChange={handleSetEnabled}
      onRefresh={() => void refreshAntigravityUsage()}
    >
      <>
        <div className="grid gap-3 md:grid-cols-3">
          <StatCard
            label={translate(
              'auto.components.stats.AntigravityUsagePane.inputTokens',
              'Input tokens'
            )}
            value={formatTokens(summary?.inputTokens ?? 0)}
            icon={<Sparkles className="size-4" />}
          />
          <StatCard
            label={translate(
              'auto.components.stats.AntigravityUsagePane.outputTokens',
              'Output tokens'
            )}
            value={formatTokens(summary?.outputTokens ?? 0)}
            icon={<Activity className="size-4" />}
          />
          <StatCard
            label={translate('auto.components.stats.AntigravityUsagePane.cacheRead', 'Cache read')}
            value={formatTokens(summary?.cacheReadTokens ?? 0)}
            icon={<DatabaseZap className="size-4" />}
          />
          <StatCard
            label={translate('auto.components.stats.AntigravityUsagePane.cacheWrite', 'Cache write')}
            value={formatTokens(summary?.cacheWriteTokens ?? 0)}
            icon={<Upload className="size-4" />}
          />
          <StatCard
            label={translate(
              'auto.components.stats.AntigravityUsagePane.thinkingOutput',
              'Thinking output'
            )}
            value={formatTokens(summary?.thinkingOutputTokens ?? 0)}
            icon={<Brain className="size-4" />}
          />
          <StatCard
            label={translate(
              'auto.components.stats.AntigravityUsagePane.sessionsGenerations',
              'Sessions / Generations'
            )}
            value={`${(summary?.sessions ?? 0).toLocaleString()} / ${(summary?.generations ?? 0).toLocaleString()}`}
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
            title={translate('auto.components.stats.AntigravityUsagePane.byModel', 'By model')}
            topLabel={translate(
              'auto.components.stats.AntigravityUsagePane.topModel',
              'Top model:'
            )}
            topValue={summary?.topModel}
            rows={modelBreakdown.map((row) => ({
              key: row.key,
              label: row.label,
              tokens: row.totalTokens,
              sessions: row.sessions,
              eventsOrTurns: row.generations,
              estimatedCostUsd: row.estimatedCostUsd,
              detail: usageIdentityDetail(row)
            }))}
            eventsOrTurns="events"
          />
          <UsageBreakdownSection
            title={translate('auto.components.stats.AntigravityUsagePane.byProject', 'By project')}
            topLabel={translate(
              'auto.components.stats.AntigravityUsagePane.topProject',
              'Top project:'
            )}
            topValue={summary?.topProject}
            rows={projectBreakdown.map((row) => ({
              key: row.key,
              label: row.label,
              tokens: row.totalTokens,
              sessions: row.sessions,
              eventsOrTurns: row.generations,
              estimatedCostUsd: row.estimatedCostUsd
            }))}
            eventsOrTurns="events"
          />
        </div>

        <UsageRecentSessionsTable
          title={translate(
            'auto.components.stats.AntigravityUsagePane.recentSessions',
            'Recent sessions'
          )}
          description={translate(
            'auto.components.stats.AntigravityUsagePane.recentSessionsDescription',
            'Most recent local Antigravity sessions in this scope.'
          )}
          headings={[
            translate(
              'auto.components.stats.AntigravityUsagePane.headingLastActive',
              'Last active'
            ),
            translate('auto.components.stats.AntigravityUsagePane.headingProject', 'Project'),
            translate('auto.components.stats.AntigravityUsagePane.headingModel', 'Model'),
            translate(
              'auto.components.stats.AntigravityUsagePane.headingGenerations',
              'Generations'
            ),
            translate('auto.components.stats.AntigravityUsagePane.headingInput', 'Input'),
            translate('auto.components.stats.AntigravityUsagePane.headingOutput', 'Output'),
            translate('auto.components.stats.AntigravityUsagePane.headingTotal', 'Total')
          ]}
          unknownModel={translate(
            'auto.components.stats.AntigravityUsagePane.unknownModel',
            'Unknown'
          )}
          rows={recentSessions}
          getActivity={(row) => row.generations}
          getTrailingTokens={(row) => row.totalTokens}
        />
      </>
    </UsageTrackingPaneShell>
  )
}
