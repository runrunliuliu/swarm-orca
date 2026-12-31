import type {
  ClaudeUsageDailyPoint,
  ClaudeUsageScanState,
  ClaudeUsageSummary
} from '../../../../shared/claude-usage-types'
import type {
  CodexUsageDailyPoint,
  CodexUsageScanState,
  CodexUsageSummary
} from '../../../../shared/codex-usage-types'
import type {
  AntigravityUsageCostSource,
  AntigravityUsageDailyPoint,
  AntigravityUsageScanState,
  AntigravityUsageSummary
} from '../../../../shared/antigravity-usage-types'
import type {
  MuseUsageDailyPoint,
  MuseUsageScanState,
  MuseUsageSummary
} from '../../../../shared/muse-usage-types'
import type {
  OpenCodeUsageDailyPoint,
  OpenCodeUsageScanState,
  OpenCodeUsageSummary
} from '../../../../shared/opencode-usage-types'
import type {
  PiUsageCostSource,
  PiUsageDailyPoint,
  PiUsageScanState,
  PiUsageSummary
} from '../../../../shared/pi-usage-types'
import type {
  DevinUsageDailyPoint,
  DevinUsageScanState,
  DevinUsageSummary
} from '../../../../shared/devin-usage-types'
import type {
  CodebuddyUsageDailyPoint,
  CodebuddyUsageScanState,
  CodebuddyUsageSummary
} from '../../../../shared/codebuddy-usage-types'
import type {
  TraeUsageDailyPoint,
  TraeUsageScanState,
  TraeUsageSummary
} from '../../../../shared/trae-usage-types'

/**
 * The sources this renderer has a pane, a bridge and a store slice for. Membership and
 * display order do **not** come from here: they come from `usageProviderCatalog:get`, which
 * reads the main-process register (`src/main/usage/usage-provider-registry.ts`). This union
 * exists so every per-provider seam (bridge key, pane component, normalized summary) is
 * checked at compile time — adding a source fails the type check until each seam names it,
 * instead of silently leaving a provider out of the UI.
 */
export const USAGE_PROVIDER_IDS = [
  'claude',
  'codex',
  'opencode',
  'muse',
  'pi',
  'antigravity',
  'devin',
  'codebuddy',
  'trae'
] as const

export type UsageProviderId = (typeof USAGE_PROVIDER_IDS)[number]

/** The overview's own filter, shared by every source it reads. */
export type OverviewScope = 'orca' | 'all'
export type OverviewRange = '7d' | '30d' | '90d' | 'all'
export type OverviewSelection = { scope: OverviewScope; range: OverviewRange }

export type ProviderStatus =
  | 'loading'
  | 'disabled'
  | 'waiting'
  | 'scanning'
  | 'failed'
  | 'empty'
  | 'available'

/** The scan-state fields the overview reads. Every provider's own scan state is wider. */
export type UsageOverviewScanState = {
  enabled: boolean
  isScanning: boolean
  lastScanCompletedAt: number | null
  lastScanError: string | null
}

/** One day of one source, already reduced to "how many tokens that day". */
export type UsageOverviewDailySample = { day: string; totalTokens: number }

/**
 * A source's normalized row. Everything here is provider-agnostic: the per-source token
 * buckets are the only place a source's own vocabulary (pi's `cacheRead` peer bucket,
 * Antigravity's `thinkingOutput`) is flattened, and that happens once per source in
 * `usage-provider-normalization.ts`.
 */
export type UsageProviderOverview = {
  id: UsageProviderId
  status: ProviderStatus
  label: string
  enabled: boolean
  isScanning: boolean
  hasData: boolean
  lastScanCompletedAt: number | null
  lastScanError: string | null
  sessions: number | null
  activityLabel: 'turns' | 'events'
  activityCount: number | null
  totalTokens: number | null
  newInputTokens: number | null
  outputTokens: number | null
  cacheTokens: number | null
  /**
   * Input tokens inside `newInputTokens` whose cache split the source never
   * reported (e.g. the built-in Trae gateway omits every cache field). They stay
   * in the displayed totals but are excluded from `cacheShare`, so an
   * unmeasured source never dilutes a measured one as a fake 0% hit rate.
   */
  cacheUnmeasuredInputTokens?: number
  reasoningTokens: number | null
  estimatedCostUsd: number | null
  /** The provider priced some of its tokens but not all, so `estimatedCostUsd` understates the bill. */
  hasPartialCost: boolean
  /**
   * Where `estimatedCostUsd` came from. Only pi and Antigravity report it today; the other
   * sources price from Orca's own model list, which has no provenance to state.
   */
  costSource: PiUsageCostSource | AntigravityUsageCostSource | null
  topModel: string | null
  topProject: string | null
  activeDays: number | null
}

export type UsageOverviewDailyPoint = {
  day: string
  totalTokens: number
  /**
   * Per-source tokens for this day. Keyed by id so a new source needs no field here: the
   * model writes `tokensByProvider[id]` for whichever ids the catalog lists.
   */
  tokensByProvider: Record<UsageProviderId, number>
  intensity: 0 | 1 | 2 | 3 | 4
}

export type UsageOverviewModel = {
  providers: UsageProviderOverview[]
  enabledProviderCount: number
  dataProviderCount: number
  hasAnyEnabledProvider: boolean
  hasAnyData: boolean
  /** Total over the measured sources. `null` when no source measured anything. */
  totalTokens: number | null
  /** Per-source tokens, keyed by id: the aggregate structure no longer names a source. */
  tokensByProvider: Record<UsageProviderId, number | null>
  /**
   * Enabled sources that contributed nothing to these totals: they failed, or are still loading,
   * scanning or waiting for a first scan. The pane names them so a partial total is not read as
   * the whole scope's usage.
   */
  incompleteProviderIds: UsageProviderId[]
  newInputTokens: number | null
  outputTokens: number | null
  cacheTokens: number | null
  reasoningTokens: number | null
  sessions: number | null
  activityCount: number | null
  activeDays: number | null
  estimatedCostUsd: number | null
  hasPartialCost: boolean
  cacheShare: number | null
  /**
   * `cacheShare` is computed, but at least one measured source contributed input
   * tokens with no cache telemetry, so the ratio covers only part of the scope.
   */
  hasPartialCache: boolean
  daily: UsageOverviewDailyPoint[]
  bestDay: UsageOverviewDailyPoint | null
  lastUpdatedAt: number | null
}

type OverviewSourceInput<TSummary, TScanState, TDaily> = {
  /** Set when the snapshot read itself failed, so the reason survives the catch. */
  readError?: string
  scanState: TScanState | null
  summary: TSummary | null
  daily: readonly TDaily[]
}

/**
 * One entry per source. The summary type stays provider-specific on purpose: `src/shared`
 * deliberately keeps each provider's record shape (see `main/usage/usage-provider-contract.ts`),
 * so normalizing it here is the one place a new source has to be named.
 */
export type UsageOverviewInput = {
  claude: OverviewSourceInput<ClaudeUsageSummary, ClaudeUsageScanState, ClaudeUsageDailyPoint>
  codex: OverviewSourceInput<CodexUsageSummary, CodexUsageScanState, CodexUsageDailyPoint>
  opencode: OverviewSourceInput<
    OpenCodeUsageSummary,
    OpenCodeUsageScanState,
    OpenCodeUsageDailyPoint
  >
  muse: OverviewSourceInput<MuseUsageSummary, MuseUsageScanState, MuseUsageDailyPoint>
  pi: OverviewSourceInput<PiUsageSummary, PiUsageScanState, PiUsageDailyPoint>
  antigravity: OverviewSourceInput<
    AntigravityUsageSummary,
    AntigravityUsageScanState,
    AntigravityUsageDailyPoint
  >
  devin: OverviewSourceInput<DevinUsageSummary, DevinUsageScanState, DevinUsageDailyPoint>
  codebuddy: OverviewSourceInput<
    CodebuddyUsageSummary,
    CodebuddyUsageScanState,
    CodebuddyUsageDailyPoint
  >
  trae: OverviewSourceInput<TraeUsageSummary, TraeUsageScanState, TraeUsageDailyPoint>
}

/**
 * Builds a record with one entry per provider id. Callers pass a value per id instead of
 * listing providers, so a new id fails the type check here rather than silently missing a key.
 */
export function perProviderRecord<TValue>(
  valueFor: (id: UsageProviderId) => TValue
): Record<UsageProviderId, TValue> {
  return {
    claude: valueFor('claude'),
    codex: valueFor('codex'),
    opencode: valueFor('opencode'),
    muse: valueFor('muse'),
    pi: valueFor('pi'),
    antigravity: valueFor('antigravity'),
    devin: valueFor('devin'),
    codebuddy: valueFor('codebuddy'),
    trae: valueFor('trae')
  }
}

/** The zero-filled per-source token record used by a day no source reported on. */
export function emptyTokensByProvider(): Record<UsageProviderId, number> {
  return perProviderRecord(() => 0)
}
