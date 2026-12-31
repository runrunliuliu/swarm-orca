import { translate, getIntlLocale } from '@/i18n/i18n'
import { buildDailyOverview, countActiveDays } from './usage-overview-daily-series'
import {
  perProviderRecord,
  type UsageOverviewDailyPoint,
  type UsageOverviewDailySample,
  type UsageOverviewInput,
  type UsageOverviewModel,
  type UsageProviderId,
  type UsageProviderOverview
} from './usage-overview-types'
import {
  createAntigravityProvider,
  createClaudeProvider,
  createCodexProvider,
  createCodebuddyProvider,
  createDevinProvider,
  createMuseProvider,
  createOpenCodeProvider,
  createPiProvider,
  createTraeProvider,
  dailySamplesOf
} from './usage-provider-normalization'

/** A day counts as active only when it recorded tokens; an all-zero day is not activity. */
function activeDaysOf(samples: readonly UsageOverviewDailySample[]): number {
  return countActiveDays(samples.filter((entry) => entry.totalTokens > 0).map((entry) => entry.day))
}

/**
 * One call per source: the compile-time seam beside `OVERVIEW_PROVIDER_BUILDERS`. Everything
 * below this line is keyed by provider id, so adding a source never touches the aggregation.
 *
 * `activeDays` is recomputed here from the same `> 0` rule the aggregate uses, so a provider
 * row and the overview can never disagree about "how many days had activity"; a row that had
 * no measurement stays `null` instead of becoming 0.
 */
function buildProviders(input: UsageOverviewInput): UsageProviderOverview[] {
  const samples = dailySamples(input)
  return [
    createClaudeProvider(input.claude),
    createCodexProvider(input.codex),
    createOpenCodeProvider(input.opencode),
    createMuseProvider(input.muse),
    createPiProvider(input.pi),
    createAntigravityProvider(input.antigravity),
    createDevinProvider(input.devin),
    createCodebuddyProvider(input.codebuddy),
    createTraeProvider(input.trae)
  ].map((provider) => ({
    ...provider,
    activeDays: provider.activeDays === null ? null : activeDaysOf(samples[provider.id])
  }))
}

function dailySamples(
  input: UsageOverviewInput
): Record<UsageProviderId, readonly UsageOverviewDailySample[]> {
  return perProviderRecord((id) => dailySamplesOf(id, input))
}

function tokensByProviderOf(
  providers: readonly UsageProviderOverview[]
): Record<UsageProviderId, number | null> {
  return perProviderRecord(
    (id) => providers.find((provider) => provider.id === id)?.totalTokens ?? null
  )
}

export function buildUsageOverview(
  input: UsageOverviewInput,
  /**
   * The sources this build's catalog lists. Everything else is left out of the rows, the totals
   * and the daily series alike — a provider the catalog does not list has no row to explain its
   * contribution, so adding its tokens to a total would make the number unexplainable. Omitted
   * means "every source this build knows", which is the documented fallback while the catalog is
   * loading.
   */
  listedProviderIds?: readonly UsageProviderId[]
): UsageOverviewModel {
  const knownProviders = buildProviders(input)
  const providers =
    listedProviderIds === undefined
      ? knownProviders
      : knownProviders.filter((provider) => listedProviderIds.includes(provider.id))
  // A source counts as measured once it produced a token total. Unmeasured sources (not
  // enabled, failed, still waiting) never enter a sum and never become 0.
  const included = providers.filter((provider) => provider.totalTokens !== null)
  // Sources that contributed nothing to this total because they are still measuring or could not
  // be read. `enabled` cannot be required for two of them: a failed read carries no scan state at
  // all, and a source whose snapshot read has not finished is `loading`. A source that has not
  // answered at all only matters once something else has, otherwise there is no total to mislabel.
  const incompleteProviderIds = providers
    .filter(
      (provider) =>
        provider.status === 'failed' ||
        (provider.enabled && (provider.status === 'scanning' || provider.status === 'waiting')) ||
        (provider.status === 'loading' && included.length > 0)
    )
    .map((provider) => provider.id)
  const daily = buildDailyOverview(
    dailySamples(input),
    included.map((provider) => provider.id)
  )
  const bestDay =
    daily.length === 0
      ? null
      : daily.reduce<UsageOverviewDailyPoint | null>(
          (best, entry) => (!best || entry.totalTokens > best.totalTokens ? entry : best),
          null
        )
  function sumKnown(value: (provider: UsageProviderOverview) => number | null): number | null {
    let total: number | null = null
    for (const provider of included) {
      const measured = value(provider)
      if (measured !== null) {
        total = (total ?? 0) + measured
      }
    }
    return total
  }
  const newInputTokens = sumKnown((p) => p.newInputTokens)
  const cacheTokens = sumKnown((p) => p.cacheTokens)
  // Cache share only counts input a source actually split into hit/miss; tokens
  // with no cache telemetry (built-in Trae routes) stay in the display totals
  // but never enter this ratio — the same honesty rule as unpriced cost.
  let cacheShareNewInput: number | null = null
  let cacheShareCacheTokens: number | null = null
  for (const provider of included) {
    if (provider.newInputTokens === null || provider.cacheTokens === null) {
      continue
    }
    cacheShareNewInput =
      (cacheShareNewInput ?? 0) +
      Math.max(provider.newInputTokens - (provider.cacheUnmeasuredInputTokens ?? 0), 0)
    cacheShareCacheTokens = (cacheShareCacheTokens ?? 0) + provider.cacheTokens
  }
  const cacheShare =
    cacheShareNewInput !== null &&
    cacheShareCacheTokens !== null &&
    cacheShareNewInput + cacheShareCacheTokens > 0
      ? cacheShareCacheTokens / (cacheShareNewInput + cacheShareCacheTokens)
      : null
  const hasPartialCache =
    cacheShare !== null &&
    included.some((provider) => (provider.cacheUnmeasuredInputTokens ?? 0) > 0)
  const knownCost = sumKnown((p) => p.estimatedCostUsd)
  const hasPartialCost =
    knownCost !== null &&
    included.some(
      (provider) =>
        provider.hasPartialCost || (provider.hasData && provider.estimatedCostUsd === null)
    )
  const lastUpdatedAt =
    providers.reduce<number | null>(
      (latest, provider) =>
        provider.lastScanCompletedAt && (!latest || provider.lastScanCompletedAt > latest)
          ? provider.lastScanCompletedAt
          : latest,
      null
    ) ?? null

  return {
    providers,
    enabledProviderCount: providers.filter((provider) => provider.enabled).length,
    dataProviderCount: providers.filter((provider) => provider.hasData).length,
    hasAnyEnabledProvider: providers.some((provider) => provider.enabled),
    hasAnyData: included.length > 0,
    incompleteProviderIds,
    totalTokens: sumKnown((p) => p.totalTokens),
    tokensByProvider: tokensByProviderOf(providers),
    newInputTokens,
    outputTokens: sumKnown((p) => p.outputTokens),
    cacheTokens,
    reasoningTokens: sumKnown((p) => p.reasoningTokens),
    sessions: sumKnown((p) => p.sessions),
    activityCount: sumKnown((p) => p.activityCount),
    activeDays: included.length ? activeDaysOf(daily) : null,
    estimatedCostUsd: knownCost,
    hasPartialCost,
    cacheShare,
    hasPartialCache,
    daily,
    bestDay,
    lastUpdatedAt
  }
}

export function formatUsageTokens(value: number): string {
  if (value >= 1_000_000_000) {
    return `${(value / 1_000_000_000).toFixed(1)}B`
  }
  if (value >= 1_000_000) {
    return `${(value / 1_000_000).toFixed(1)}M`
  }
  if (value >= 1_000) {
    return `${(value / 1_000).toFixed(1)}k`
  }
  return value.toLocaleString(getIntlLocale())
}

export function formatUsageCost(value: number | null): string {
  if (value === null) {
    return '—'
  }
  const digits = value > 0 && value < 0.01 ? 4 : 2
  return new Intl.NumberFormat(getIntlLocale(), {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: digits,
    maximumFractionDigits: digits
  }).format(value)
}

/**
 * Cost provenance (`costSource`) is carried on the provider row for the detail pages; the
 * overview only needs to say whether the total is complete. pi's `estimated` is a complete
 * total (every turn priced, from pi's own model store), so it stays a plain amount.
 */
export function formatOverviewCost(
  cost: Pick<UsageOverviewModel, 'estimatedCostUsd' | 'hasPartialCost'>
): string {
  if (cost.estimatedCostUsd === null) {
    return translate('auto.components.stats.UsageOverviewPane.unpriced', '— · Unpriced')
  }
  const amount = formatUsageCost(cost.estimatedCostUsd)
  return cost.hasPartialCost
    ? translate(
        'auto.components.stats.UsageOverviewPane.priced',
        'Priced portion: {{amount}} · other usage unpriced',
        { amount }
      )
    : amount
}
