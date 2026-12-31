import { countActiveDays, getClaudeDailyTotal } from './usage-overview-daily-series'
import type {
  UsageOverviewDailySample,
  UsageOverviewInput,
  UsageOverviewScanState,
  UsageProviderId,
  UsageProviderOverview
} from './usage-overview-types'
import { translate } from '@/i18n/i18n'

/**
 * The seven statuses an overview row can show, and where each one comes from.
 * The workbench table in `swarm/docs/design/stats-usage/README.md` has eight
 * states: `available` plus seven reasons. Only the reasons the current scan
 * signals can support are expressed as statuses, so `available` plus six
 * reasons is the whole set here:
 *
 * - scan state not read yet (`scanState === null`)      -> loading
 * - `enabled === false`                                -> disabled
 * - enabled, never completed a scan                    -> waiting
 * - `isScanning`                                       -> scanning
 * - snapshot read failure or `lastScanError`           -> failed (row offers retry)
 * - scan succeeded, no record in this scope/range       -> empty
 * - scan succeeded, records exist in this scope/range   -> available
 *
 * The remaining design states are presentations of `available`, not statuses:
 * "records exist, measured zero" is `available` with `totalTokens === 0` (the row
 * prints 0 and `ProviderUsageRow` skips the share bar because the share is 0),
 * and "tokens but a model has no price" is `available` with
 * `estimatedCostUsd === null` or `hasPartialCost === true` (cost prints
 * "Unpriced" or "Priced portion").
 *
 * Three workbench reasons cannot be produced here because no signal carries
 * them: CLI not installed, log directory missing/unreadable (both arrive as
 * `lastScanError` -> failed), and ambiguous session attribution (P1). The design
 * says a global overview only reports reasons its signals can support.
 */
function providerStatus(
  input: {
    readError?: string
    scanState: UsageOverviewScanState | null
    summary: unknown
  },
  hasScopedRecords: boolean | undefined
): UsageProviderOverview['status'] {
  if (input.readError) {
    return 'failed'
  }
  const state = input.scanState
  if (!state) {
    return 'loading'
  }
  if (!state.enabled) {
    return 'disabled'
  }
  if (state.isScanning) {
    return 'scanning'
  }
  if (state.lastScanError) {
    return 'failed'
  }
  if (state.lastScanCompletedAt === null) {
    return 'waiting'
  }
  if (!input.summary) {
    return 'loading'
  }
  return hasScopedRecords ? 'available' : 'empty'
}

function newInputTokens(
  summary: { inputTokens: number; cachedInputTokens: number } | null
): number | null {
  return summary ? Math.max(summary.inputTokens - summary.cachedInputTokens, 0) : null
}

/** Fields every provider row starts with, so each builder below only states its own numbers. */
function baseProvider(
  id: UsageProviderId,
  label: string,
  input: {
    readError?: string
    scanState: UsageOverviewScanState | null
    summary: unknown
  },
  options: {
    hasScopedRecords: boolean | undefined
    /** The scan state's "this source has ever had data", used when the scope is empty. */
    hasAnyEver: boolean
    activityLabel: UsageProviderOverview['activityLabel']
  }
): Pick<
  UsageProviderOverview,
  | 'id'
  | 'label'
  | 'status'
  | 'enabled'
  | 'isScanning'
  | 'hasData'
  | 'lastScanCompletedAt'
  | 'lastScanError'
  | 'activityLabel'
> {
  const status = providerStatus(input, options.hasScopedRecords)
  return {
    id,
    label,
    status,
    enabled: input.scanState?.enabled ?? false,
    isScanning: input.scanState?.isScanning ?? false,
    // "available" means this scope measured records; otherwise carry the scan state's
    // "has data somewhere" flag so a source that has history but nothing in this range is not
    // reported as never having produced anything.
    hasData: status === 'available' || options.hasAnyEver,
    lastScanCompletedAt: input.scanState?.lastScanCompletedAt ?? null,
    lastScanError: input.readError ?? input.scanState?.lastScanError ?? null,
    activityLabel: options.activityLabel
  }
}

export function createClaudeProvider(input: UsageOverviewInput['claude']): UsageProviderOverview {
  const base = baseProvider('claude', providerLabel('claude'), input, {
    hasScopedRecords: input.summary?.hasAnyClaudeData,
    hasAnyEver: input.scanState?.hasAnyClaudeData ?? false,
    activityLabel: 'turns'
  })
  const summary = base.status === 'available' ? input.summary : null
  const dailyActiveDays = summary ? input.daily.map((entry) => entry.day) : []
  return {
    ...base,
    sessions: summary?.sessions ?? null,
    activityCount: summary?.turns ?? null,
    totalTokens: summary
      ? summary.inputTokens +
        summary.outputTokens +
        summary.cacheReadTokens +
        summary.cacheWriteTokens
      : null,
    newInputTokens: summary?.inputTokens ?? null,
    outputTokens: summary?.outputTokens ?? null,
    cacheTokens: summary ? summary.cacheReadTokens + summary.cacheWriteTokens : null,
    reasoningTokens: null,
    estimatedCostUsd: summary?.estimatedCostUsd ?? null,
    // A partly priced set: the summary's money figure covers only the rows a price list knew.
    hasPartialCost: summary?.hasUnpricedModels ?? false,
    costSource: null,
    topModel: summary?.topModel ?? null,
    topProject: summary?.topProject ?? null,
    activeDays: summary ? countActiveDays(dailyActiveDays) : null
  }
}

export function createCodexProvider(input: UsageOverviewInput['codex']): UsageProviderOverview {
  const base = baseProvider('codex', providerLabel('codex'), input, {
    hasScopedRecords: input.summary?.hasAnyCodexData,
    hasAnyEver: input.scanState?.hasAnyCodexData ?? false,
    activityLabel: 'events'
  })
  const summary = base.status === 'available' ? input.summary : null
  return {
    ...base,
    sessions: summary?.sessions ?? null,
    activityCount: summary?.events ?? null,
    totalTokens: summary?.totalTokens ?? null,
    newInputTokens: newInputTokens(summary),
    outputTokens: summary?.outputTokens ?? null,
    cacheTokens: summary?.cachedInputTokens ?? null,
    reasoningTokens: summary?.reasoningOutputTokens ?? null,
    estimatedCostUsd: summary?.estimatedCostUsd ?? null,
    hasPartialCost: summary?.hasUnpricedModels ?? false,
    // Codex reports no price provenance: Orca prices it from its own model list.
    costSource: null,
    topModel: summary?.topModel ?? null,
    topProject: summary?.topProject ?? null,
    activeDays: summary ? countActiveDays(input.daily.map((entry) => entry.day)) : null
  }
}

export function createOpenCodeProvider(
  input: UsageOverviewInput['opencode']
): UsageProviderOverview {
  const base = baseProvider('opencode', providerLabel('opencode'), input, {
    hasScopedRecords: input.summary?.hasAnyOpenCodeData,
    hasAnyEver: input.scanState?.hasAnyOpenCodeData ?? false,
    activityLabel: 'events'
  })
  const summary = base.status === 'available' ? input.summary : null
  return {
    ...base,
    sessions: summary?.sessions ?? null,
    activityCount: summary?.events ?? null,
    totalTokens: summary?.totalTokens ?? null,
    newInputTokens: newInputTokens(summary),
    outputTokens: summary?.outputTokens ?? null,
    cacheTokens: summary?.cachedInputTokens ?? null,
    reasoningTokens: summary?.reasoningOutputTokens ?? null,
    estimatedCostUsd: summary?.estimatedCostUsd ?? null,
    // Same rule as Claude: the summary adds only the priced rows, so a mixed set is partial.
    hasPartialCost: summary?.hasUnpricedModels ?? false,
    costSource: null,
    topModel: summary?.topModel ?? null,
    topProject: summary?.topProject ?? null,
    activeDays: summary ? countActiveDays(input.daily.map((entry) => entry.day)) : null
  }
}

export function createMuseProvider(input: UsageOverviewInput['muse']): UsageProviderOverview {
  const base = baseProvider('muse', providerLabel('muse'), input, {
    hasScopedRecords: input.summary?.hasAnyMuseData,
    hasAnyEver: input.scanState?.hasAnyMuseData ?? false,
    activityLabel: 'events'
  })
  const summary = base.status === 'available' ? input.summary : null
  return {
    ...base,
    sessions: summary?.sessions ?? null,
    activityCount: summary?.events ?? null,
    totalTokens: summary?.totalTokens ?? null,
    newInputTokens: newInputTokens(summary),
    outputTokens: summary?.outputTokens ?? null,
    cacheTokens: summary?.cachedInputTokens ?? null,
    reasoningTokens: summary?.reasoningOutputTokens ?? null,
    // Muse logs carry no price.
    estimatedCostUsd: null,
    hasPartialCost: false,
    costSource: null,
    topModel: summary?.topModel ?? null,
    topProject: summary?.topProject ?? null,
    activeDays: summary ? countActiveDays(input.daily.map((entry) => entry.day)) : null
  }
}

export function createPiProvider(input: UsageOverviewInput['pi']): UsageProviderOverview {
  const base = baseProvider('pi', providerLabel('pi'), input, {
    hasScopedRecords: input.summary?.hasAnyPiData,
    hasAnyEver: input.scanState?.hasAnyPiData ?? false,
    activityLabel: 'turns'
  })
  const summary = base.status === 'available' ? input.summary : null
  return {
    ...base,
    sessions: summary?.sessions ?? null,
    activityCount: summary?.turns ?? null,
    totalTokens: summary?.totalTokens ?? null,
    // pi writes `cacheRead`/`cacheWrite` as peers of `input`, so uncached input is `input`.
    newInputTokens: summary?.inputTokens ?? null,
    outputTokens: summary?.outputTokens ?? null,
    cacheTokens: summary ? summary.cacheReadTokens + summary.cacheWriteTokens : null,
    reasoningTokens: summary?.reasoningOutputTokens ?? null,
    estimatedCostUsd: summary?.estimatedCostUsd ?? null,
    // Why not `costSource !== 'provider'`: pi's usual state is `estimated` — every counted
    // turn priced, just from pi's own model store. That is a fully priced total, so only an
    // actually unpriced turn may mark the amount as a partial sum.
    hasPartialCost: summary?.hasUnpricedModels ?? false,
    costSource: summary?.costSource ?? null,
    topModel: summary?.topModel ?? null,
    topProject: summary?.topProject ?? null,
    activeDays: summary ? countActiveDays(input.daily.map((entry) => entry.day)) : null
  }
}

export function createAntigravityProvider(
  input: UsageOverviewInput['antigravity']
): UsageProviderOverview {
  const base = baseProvider('antigravity', providerLabel('antigravity'), input, {
    hasScopedRecords: input.summary?.hasAnyAntigravityData,
    hasAnyEver: input.scanState?.hasAnyAntigravityData ?? false,
    activityLabel: 'events'
  })
  const summary = base.status === 'available' ? input.summary : null
  return {
    ...base,
    sessions: summary?.sessions ?? null,
    // One generation is one model call, which is this source's activity unit.
    activityCount: summary?.generations ?? null,
    totalTokens: summary?.totalTokens ?? null,
    newInputTokens: summary?.inputTokens ?? null,
    outputTokens: summary?.outputTokens ?? null,
    cacheTokens: summary ? summary.cacheReadTokens + summary.cacheWriteTokens : null,
    // `thinkingOutputTokens` is a subset of output, not an extra addend.
    reasoningTokens: summary?.thinkingOutputTokens ?? null,
    estimatedCostUsd: summary?.estimatedCostUsd ?? null,
    hasPartialCost: summary?.hasUnpricedModels ?? false,
    costSource: summary?.costSource ?? null,
    topModel: summary?.topModel ?? null,
    topProject: summary?.topProject ?? null,
    activeDays: summary ? countActiveDays(input.daily.map((entry) => entry.day)) : null
  }
}

export function createDevinProvider(input: UsageOverviewInput['devin']): UsageProviderOverview {
  const base = baseProvider('devin', providerLabel('devin'), input, {
    hasScopedRecords: input.summary?.hasAnyDevinData,
    hasAnyEver: input.scanState?.hasAnyDevinData ?? false,
    activityLabel: 'events'
  })
  const summary = base.status === 'available' ? input.summary : null
  return {
    ...base,
    sessions: summary?.sessions ?? null,
    activityCount: summary?.events ?? null,
    totalTokens: summary?.totalTokens ?? null,
    newInputTokens: newInputTokens(summary),
    outputTokens: summary?.outputTokens ?? null,
    cacheTokens: summary?.cachedInputTokens ?? null,
    reasoningTokens: summary?.reasoningOutputTokens ?? null,
    // Devin transcripts carry no price.
    estimatedCostUsd: null,
    hasPartialCost: false,
    costSource: null,
    topModel: summary?.topModel ?? null,
    topProject: summary?.topProject ?? null,
    activeDays: summary ? countActiveDays(input.daily.map((entry) => entry.day)) : null
  }
}

export function createCodebuddyProvider(
  input: UsageOverviewInput['codebuddy']
): UsageProviderOverview {
  const base = baseProvider('codebuddy', providerLabel('codebuddy'), input, {
    hasScopedRecords: input.summary?.hasAnyCodebuddyData,
    hasAnyEver: input.scanState?.hasAnyCodebuddyData ?? false,
    activityLabel: 'events'
  })
  const summary = base.status === 'available' ? input.summary : null
  return {
    ...base,
    sessions: summary?.sessions ?? null,
    activityCount: summary?.events ?? null,
    totalTokens: summary?.totalTokens ?? null,
    newInputTokens: newInputTokens(summary),
    outputTokens: summary?.outputTokens ?? null,
    cacheTokens: summary?.cachedInputTokens ?? null,
    reasoningTokens: summary?.reasoningOutputTokens ?? null,
    // CodeBuddy logs carry no price.
    estimatedCostUsd: null,
    hasPartialCost: false,
    costSource: null,
    topModel: summary?.topModel ?? null,
    topProject: summary?.topProject ?? null,
    activeDays: summary ? countActiveDays(input.daily.map((entry) => entry.day)) : null
  }
}

export function createTraeProvider(input: UsageOverviewInput['trae']): UsageProviderOverview {
  const base = baseProvider('trae', providerLabel('trae'), input, {
    hasScopedRecords: input.summary?.hasAnyTraeData,
    hasAnyEver: input.scanState?.hasAnyTraeData ?? false,
    activityLabel: 'events'
  })
  const summary = base.status === 'available' ? input.summary : null
  return {
    ...base,
    sessions: summary?.sessions ?? null,
    activityCount: summary?.events ?? null,
    totalTokens: summary?.totalTokens ?? null,
    newInputTokens: newInputTokens(summary),
    outputTokens: summary?.outputTokens ?? null,
    cacheTokens: summary?.cachedInputTokens ?? null,
    // Built-in Trae routes serialize no cache fields at all; those input tokens
    // are unmeasured, so the overview keeps them out of the cache-share ratio.
    cacheUnmeasuredInputTokens: summary?.unmeasuredInputTokens ?? 0,
    reasoningTokens: summary?.reasoningOutputTokens ?? null,
    // Trae rollout logs carry no price.
    estimatedCostUsd: null,
    hasPartialCost: false,
    costSource: null,
    topModel: summary?.topModel ?? null,
    topProject: summary?.topProject ?? null,
    activeDays: summary ? countActiveDays(input.daily.map((entry) => entry.day)) : null
  }
}

/**
 * Display labels stay in the renderer because they are translated strings, while the
 * catalog's `label` is the main-process product name (`Claude Code`, `pi`, …). Existing
 * labels are unchanged on purpose: the settings page's tabs already read this way.
 */
function providerLabel(id: UsageProviderId): string {
  switch (id) {
    case 'claude':
      return translate('auto.components.stats.usage.overview.model.544d6d4c16', 'Claude')
    case 'codex':
      return translate('auto.components.stats.usage.overview.model.eb220d193b', 'Codex')
    case 'opencode':
      return translate('auto.components.stats.usage.overview.model.bc474051e5', 'OpenCode')
    case 'muse':
      return translate('auto.lib.agent.catalog.muse_label', 'Muse')
    case 'pi':
      return translate('auto.lib.agent.catalog.302934c5d9', 'Pi')
    case 'antigravity':
      return translate('auto.lib.agent.catalog.691dd11789', 'Antigravity')
    case 'devin':
      return translate('auto.lib.agent.catalog.fc80296033', 'Devin')
    case 'codebuddy':
      return translate('auto.lib.agent.catalog.codebuddy_label', 'CodeBuddy')
    case 'trae':
      return translate('auto.lib.agent.catalog.060d152fb5', 'Trae')
  }
}

/**
 * The one compile-time seam for "how a source becomes an overview row". Order is not decided
 * here (the catalog decides it); this map only says which normalizer reads which input, so a
 * new source fails the type check until it has one.
 */
export const OVERVIEW_PROVIDER_BUILDERS: {
  readonly [K in UsageProviderId]: (input: UsageOverviewInput[K]) => UsageProviderOverview
} = {
  claude: createClaudeProvider,
  codex: createCodexProvider,
  opencode: createOpenCodeProvider,
  muse: createMuseProvider,
  pi: createPiProvider,
  antigravity: createAntigravityProvider,
  devin: createDevinProvider,
  codebuddy: createCodebuddyProvider,
  trae: createTraeProvider
}

/**
 * How each source's own daily rows reduce to "tokens that day". Kept beside the builders
 * because it is the same per-source knowledge: Claude's log has no `totalTokens` column while
 * every other source writes one.
 */
export function dailySamplesOf(
  id: UsageProviderId,
  input: UsageOverviewInput
): readonly UsageOverviewDailySample[] {
  switch (id) {
    case 'claude':
      return input.claude.daily.map((entry) => ({
        day: entry.day,
        totalTokens: getClaudeDailyTotal(entry)
      }))
    case 'codex':
      return input.codex.daily
    case 'opencode':
      return input.opencode.daily
    case 'muse':
      return input.muse.daily
    case 'pi':
      return input.pi.daily
    case 'antigravity':
      return input.antigravity.daily
    case 'devin':
      return input.devin.daily
    case 'codebuddy':
      return input.codebuddy.daily
    case 'trae':
      return input.trae.daily
  }
}
