/**
 * Persistence, rollups and the snapshot reads the IPC layer serves for pi usage.
 *
 * Two deliberate differences from the other four providers:
 *
 * - No `electron` import. `initPiUsagePath(userDataDir)` is called by the startup observer
 *   that owns `app.getPath('userData')`, so the store and its tests run with no Electron
 *   app object at all (the same reason Codex splits `initCodexUsagePath` out).
 * - `enabled` defaults to `false`: scanning pi logs is opt-in like every other provider,
 *   and the catalog handler reports the stored flag rather than inventing one.
 */
import { basename, join } from 'node:path'
import {
  usageModelBreakdownKey,
  usageModelIdentityKey
} from '../usage/usage-rollup-records'
import type {
  PiUsageBreakdownKind,
  PiUsageBreakdownRow,
  PiUsageCostSource,
  PiUsageDailyPoint,
  PiUsageRange,
  PiUsageScope,
  PiUsageSessionRow,
  PiUsageSnapshot,
  PiUsageSummary
} from '../../shared/pi-usage-types'
import type { Store } from '../persistence'
import { highestUsageKey } from '../usage/highest-usage-key'
import { UsageProviderStoreLifecycle } from '../usage/usage-provider-store-lifecycle'
import { filterUsageDaily, filterUsageSessions } from '../usage/usage-scope-filters'
import {
  PI_USAGE_SCHEMA_VERSION,
  piUsageProvider,
  type PiUsageDailyAggregate,
  type PiUsageMetric,
  type PiUsagePersistedState,
  type PiUsageSession
} from './pi-usage-provider'

let piUsageFile: string | null = null

export function initPiUsagePath(userDataDir: string): void {
  piUsageFile = join(userDataDir, 'orca-pi-usage.json')
}

function resolvePiUsageFile(): string {
  if (!piUsageFile) {
    throw new Error('pi usage cache path is unset; call initPiUsagePath(userDataDir) first')
  }
  return piUsageFile
}

export function getDefaultPiUsageState(): PiUsagePersistedState {
  return {
    schemaVersion: PI_USAGE_SCHEMA_VERSION,
    worktreeFingerprint: null,
    processedFiles: [],
    sessions: [],
    dailyAggregates: [],
    scanState: {
      enabled: false,
      lastScanStartedAt: null,
      lastScanCompletedAt: null,
      lastScanError: null
    }
  }
}

export function normalizePiUsageState(state: PiUsagePersistedState): PiUsagePersistedState {
  if (state.schemaVersion !== PI_USAGE_SCHEMA_VERSION) {
    // Why: a projection from another schema cannot be trusted; rescan, keep the opt-in.
    const defaults = getDefaultPiUsageState()
    return {
      ...defaults,
      scanState: { ...defaults.scanState, enabled: state.scanState?.enabled ?? false }
    }
  }
  return {
    ...state,
    processedFiles: (state.processedFiles ?? []).map((file) => ({
      ...file,
      sessions: file.sessions ?? [],
      dailyAggregates: file.dailyAggregates ?? [],
      ownedTurnKeys: file.ownedTurnKeys ?? [],
      hasDeferredClaims: file.hasDeferredClaims ?? true,
      parsedBytes: file.parsedBytes ?? 0,
      // A cache written before the resume proof existed cannot be verified, so it resumes
      // nowhere: the next scan re-reads that file once and records the digests.
      parseResumeState: file.parseResumeState ?? null,
      sessionId: file.sessionId ?? '',
      sessionCwd: file.sessionCwd ?? null,
      currentModel: file.currentModel ?? null,
      currentProvider: file.currentProvider ?? null,
      currentThinkingLevel: file.currentThinkingLevel ?? null,
      // Passthrough, not `?? 1`: caches written before the marker must stay
      // unmarked so the next scan rebuilds them once (issue #290).
      identityDimensions: file.identityDimensions
    })),
    sessions: state.sessions ?? [],
    dailyAggregates: state.dailyAggregates ?? []
  }
}

/**
 * The three price states the overview has to label, decided from counted turns only:
 * no priced turn at all is `unknown` (the money figure is null, tokens still counted);
 * a uniform priced set is `provider` or `estimated`; anything else — both kinds mixed, or
 * some turns carrying no price — is `mixed`, and `hasUnpricedModels` says whether
 * unpriced turns are part of why.
 */
export function resolvePiCostSource(metric: PiUsageMetric): PiUsageCostSource {
  if (metric.providerPricedTurns + metric.estimatedPricedTurns === 0) {
    return 'unknown'
  }
  if (metric.unpricedTurns > 0) {
    return 'mixed'
  }
  if (metric.providerPricedTurns === 0) {
    return 'estimated'
  }
  return metric.estimatedPricedTurns === 0 ? 'provider' : 'mixed'
}

type PiUsageTotals = PiUsageMetric & {
  turns: number
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  reasoningOutputTokens: number
  totalTokens: number
}

function emptyTotals(): PiUsageTotals {
  return {
    turns: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    reasoningOutputTokens: 0,
    totalTokens: 0,
    costUsd: 0,
    providerPricedTurns: 0,
    estimatedPricedTurns: 0,
    unpricedTurns: 0
  }
}

function addDailyRow(totals: PiUsageTotals, row: PiUsageDailyAggregate): void {
  totals.turns += row.eventCount
  totals.inputTokens += row.inputTokens
  totals.cacheReadTokens += row.cachedInputTokens
  totals.cacheWriteTokens += row.cacheWriteTokens
  totals.outputTokens += row.outputTokens
  totals.reasoningOutputTokens += row.reasoningOutputTokens
  totals.totalTokens += row.totalTokens
  totals.costUsd += row.costUsd
  totals.providerPricedTurns += row.providerPricedTurns
  totals.estimatedPricedTurns += row.estimatedPricedTurns
  totals.unpricedTurns += row.unpricedTurns
}

function scopedDaily(
  state: PiUsagePersistedState,
  scope: PiUsageScope,
  range: PiUsageRange
): PiUsageDailyAggregate[] {
  return filterUsageDaily(state.dailyAggregates, scope, range)
}

function scopedSessions(
  state: PiUsagePersistedState,
  scope: PiUsageScope,
  range: PiUsageRange
): PiUsageSession[] {
  return filterUsageSessions(state.sessions, scope, range)
}

/** Display label for one model identity: `provider/model`, effort suffix when recorded. */
export function piModelIdentityLabel(parts: {
  model: string | null
  provider?: string | null
  reasoningEffort?: string | null
}): string {
  const base = parts.model ?? 'Unknown model'
  const qualified = parts.provider ? `${parts.provider}/${base}` : base
  return parts.reasoningEffort ? `${qualified} · ${parts.reasoningEffort}` : qualified
}

function piDailyModelIdentity(row: PiUsageDailyAggregate): string {
  return usageModelIdentityKey({
    model: row.model,
    provider: row.provider,
    reasoningEffort: row.reasoningEffort
  })
}

export function buildPiUsageSummary(
  state: PiUsagePersistedState,
  scope: PiUsageScope,
  range: PiUsageRange
): PiUsageSummary {
  const daily = scopedDaily(state, scope, range)
  const sessions = scopedSessions(state, scope, range)
  const totals = emptyTotals()
  const byModel = new Map<string, { tokens: number; label: string }>()
  const byProject = new Map<string, number>()
  for (const row of daily) {
    addDailyRow(totals, row)
    const identity = piDailyModelIdentity(row)
    const entry = byModel.get(identity) ?? {
      tokens: 0,
      label: piModelIdentityLabel(row)
    }
    entry.tokens += row.totalTokens
    byModel.set(identity, entry)
    byProject.set(row.projectLabel, (byProject.get(row.projectLabel) ?? 0) + row.totalTokens)
  }
  const priced = totals.providerPricedTurns + totals.estimatedPricedTurns
  const topModelEntry = [...byModel.values()].sort((a, b) => b.tokens - a.tokens)[0]
  return {
    scope,
    range,
    sessions: sessions.length,
    turns: totals.turns,
    inputTokens: totals.inputTokens,
    cacheReadTokens: totals.cacheReadTokens,
    cacheWriteTokens: totals.cacheWriteTokens,
    outputTokens: totals.outputTokens,
    reasoningOutputTokens: totals.reasoningOutputTokens,
    totalTokens: totals.totalTokens,
    estimatedCostUsd: priced > 0 ? totals.costUsd : null,
    costSource: resolvePiCostSource(totals),
    hasUnpricedModels: totals.unpricedTurns > 0,
    topModel: topModelEntry?.label ?? null,
    topProject: highestUsageKey(byProject),
    hasAnyPiData: sessions.length > 0 || daily.length > 0
  }
}

export function buildPiUsageDaily(
  state: PiUsagePersistedState,
  scope: PiUsageScope,
  range: PiUsageRange
): PiUsageDailyPoint[] {
  const byDay = new Map<string, PiUsageDailyPoint>()
  for (const row of scopedDaily(state, scope, range)) {
    const existing = byDay.get(row.day) ?? {
      day: row.day,
      inputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      reasoningOutputTokens: 0,
      totalTokens: 0
    }
    existing.inputTokens += row.inputTokens
    existing.cacheReadTokens += row.cachedInputTokens
    existing.cacheWriteTokens += row.cacheWriteTokens
    existing.outputTokens += row.outputTokens
    existing.reasoningOutputTokens += row.reasoningOutputTokens
    existing.totalTokens += row.totalTokens
    byDay.set(row.day, existing)
  }
  return [...byDay.values()].sort((left, right) => left.day.localeCompare(right.day))
}

/** Which sessions touched each breakdown key, deduped per session. */
function countSessionsPerKey(
  sessions: readonly PiUsageSession[],
  scope: PiUsageScope,
  kind: PiUsageBreakdownKind,
  rows: Map<string, PiUsageBreakdownRow>
): void {
  for (const session of sessions) {
    const keys =
      kind === 'model'
        ? session.modelBreakdown.map((entry) => usageModelBreakdownKey(entry))
        : session.locationBreakdown
            .filter((entry) => scope === 'all' || entry.worktreeId !== null)
            .map((entry) => entry.locationKey)
    for (const key of new Set(keys)) {
      const row = rows.get(key)
      if (row) {
        row.sessions++
      }
    }
  }
}

export function buildPiUsageBreakdown(
  state: PiUsagePersistedState,
  scope: PiUsageScope,
  range: PiUsageRange,
  kind: PiUsageBreakdownKind
): PiUsageBreakdownRow[] {
  const rows = new Map<string, PiUsageBreakdownRow>()
  const metricsByKey = new Map<string, PiUsageMetric>()
  const daily = scopedDaily(state, scope, range)
  if (daily.length === 0) {
    return []
  }
  for (const dailyRow of daily) {
    const isModel = kind === 'model'
    const key = isModel ? piDailyModelIdentity(dailyRow) : dailyRow.projectKey
    const label = isModel
      ? piModelIdentityLabel(dailyRow)
      : dailyRow.projectLabel
    const existing = rows.get(key) ?? {
      key,
      label,
      ...(isModel
        ? {
            model: dailyRow.model,
            provider: dailyRow.provider ?? null,
            reasoningEffort: dailyRow.reasoningEffort ?? null
          }
        : {}),
      sessions: 0,
      turns: 0,
      inputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      reasoningOutputTokens: 0,
      totalTokens: 0,
      estimatedCostUsd: null,
      costSource: 'unknown' as const
    }
    existing.turns += dailyRow.eventCount
    existing.inputTokens += dailyRow.inputTokens
    existing.cacheReadTokens += dailyRow.cachedInputTokens
    existing.cacheWriteTokens += dailyRow.cacheWriteTokens
    existing.outputTokens += dailyRow.outputTokens
    existing.reasoningOutputTokens += dailyRow.reasoningOutputTokens
    existing.totalTokens += dailyRow.totalTokens
    rows.set(key, existing)
    const metric = metricsByKey.get(key) ?? {
      cacheWriteTokens: 0,
      costUsd: 0,
      providerPricedTurns: 0,
      estimatedPricedTurns: 0,
      unpricedTurns: 0
    }
    metric.costUsd += dailyRow.costUsd
    metric.providerPricedTurns += dailyRow.providerPricedTurns
    metric.estimatedPricedTurns += dailyRow.estimatedPricedTurns
    metric.unpricedTurns += dailyRow.unpricedTurns
    metricsByKey.set(key, metric)
  }
  countSessionsPerKey(scopedSessions(state, scope, range), scope, kind, rows)
  for (const row of rows.values()) {
    const metric = metricsByKey.get(row.key)
    if (!metric) {
      continue
    }
    row.costSource = resolvePiCostSource(metric)
    row.estimatedCostUsd =
      metric.providerPricedTurns + metric.estimatedPricedTurns > 0 ? metric.costUsd : null
  }
  return [...rows.values()].sort((left, right) => right.totalTokens - left.totalTokens)
}

export function buildPiUsageRecentSessions(
  state: PiUsagePersistedState,
  scope: PiUsageScope,
  range: PiUsageRange,
  limit = 10
): PiUsageSessionRow[] {
  return scopedSessions(state, scope, range)
    .slice(0, limit)
    .map((session) => {
      const locations = session.locationBreakdown.filter(
        (entry) => scope === 'all' || entry.worktreeId !== null
      )
      const scoped = locations.length > 0 ? locations : session.locationBreakdown
      let cacheWriteTokens = 0
      let costUsd = 0
      let pricedTurns = 0
      for (const entry of scoped) {
        cacheWriteTokens += entry.cacheWriteTokens
        costUsd += entry.costUsd
        pricedTurns += entry.providerPricedTurns + entry.estimatedPricedTurns
      }
      return {
        sessionId: session.sessionId,
        lastActiveAt: session.lastTimestamp,
        durationMinutes: Math.max(
          0,
          Math.round(
            (new Date(session.lastTimestamp).getTime() -
              new Date(session.firstTimestamp).getTime()) /
              60_000
          )
        ),
        projectLabel:
          scoped.length > 1
            ? 'Multiple locations'
            : (scoped[0]?.projectLabel ?? session.primaryProjectLabel),
        model: session.primaryModel,
        turns: session.eventCount,
        inputTokens: session.totalInputTokens,
        cacheReadTokens: session.totalCachedInputTokens,
        cacheWriteTokens,
        outputTokens: session.totalOutputTokens,
        reasoningOutputTokens: session.totalReasoningOutputTokens,
        totalTokens: session.totalTokens,
        estimatedCostUsd: pricedTurns > 0 ? costUsd : null
      }
    })
}

export class PiUsageStore extends UsageProviderStoreLifecycle<
  'processedFiles',
  PiUsagePersistedState,
  'hasAnyPiData'
> {
  /**
   * The last scan's per-file read failures, if any. Not persisted: it describes *this* process's
   * last attempt, and the projection that survived is already in the cached state.
   */
  private fileReadError: string | null = null

  constructor(store: Pick<Store, 'getRepos' | 'getAllWorktreeMeta'>) {
    super(store, {
      logTag: '[pi-usage]',
      resolveCacheFile: resolvePiUsageFile,
      createDefaultState: getDefaultPiUsageState,
      normalizeState: normalizePiUsageState,
      sourceKey: 'processedFiles',
      dataPresenceKey: 'hasAnyPiData',
      // Why wrap the provider scan: the lifecycle owns `lastScanError` and clears it after a
      // scan that did not throw, but "one file was unreadable" is a *successful* scan whose
      // result is partial (the previous projection for that file was kept). The wrapper collects
      // those files so `getScanState` below can say so instead of reporting a clean scan.
      scan: async (worktrees, previous) => {
        this.fileReadError = null
        const unreadable: string[] = []
        const result = await piUsageProvider.scan(worktrees, previous, {
          onFileError: (path) => unreadable.push(basename(path))
        })
        this.fileReadError =
          unreadable.length > 0
            ? `could not read ${unreadable.length} pi session file(s): ${unreadable.join(', ')}`
            : null
        return result
      }
    })
  }

  /**
   * Why the override: the base method builds the public scan state from `state.scanState`, and
   * the lifecycle resets that field on success — so a partial scan would look perfect. A real
   * scan error still wins when both exist: it explains more about this attempt than a file list.
   */
  override getScanState() {
    const state = super.getScanState()
    return this.fileReadError
      ? { ...state, lastScanError: state.lastScanError ?? this.fileReadError }
      : state
  }

  getCachedDailyAggregates(): readonly PiUsageDailyAggregate[] {
    return this.state.dailyAggregates
  }

  getSnapshot(
    scope: PiUsageScope,
    range: PiUsageRange,
    recentSessionLimit = 10
  ): PiUsageSnapshot {
    return {
      scanState: this.getScanState(),
      summary: buildPiUsageSummary(this.state, scope, range),
      daily: buildPiUsageDaily(this.state, scope, range),
      modelBreakdown: buildPiUsageBreakdown(this.state, scope, range, 'model'),
      projectBreakdown: buildPiUsageBreakdown(this.state, scope, range, 'project'),
      recentSessions: buildPiUsageRecentSessions(this.state, scope, range, recentSessionLimit)
    }
  }

  async getSummary(scope: PiUsageScope, range: PiUsageRange): Promise<PiUsageSummary> {
    await this.refresh(false)
    return buildPiUsageSummary(this.state, scope, range)
  }

  async getDaily(scope: PiUsageScope, range: PiUsageRange): Promise<PiUsageDailyPoint[]> {
    await this.refresh(false)
    return buildPiUsageDaily(this.state, scope, range)
  }

  async getBreakdown(
    scope: PiUsageScope,
    range: PiUsageRange,
    kind: PiUsageBreakdownKind
  ): Promise<PiUsageBreakdownRow[]> {
    await this.refresh(false)
    return buildPiUsageBreakdown(this.state, scope, range, kind)
  }

  async getRecentSessions(
    scope: PiUsageScope,
    range: PiUsageRange,
    limit = 10
  ): Promise<PiUsageSessionRow[]> {
    await this.refresh(false)
    return buildPiUsageRecentSessions(this.state, scope, range, limit)
  }
}

/**
 * The single pi store instance for this process.
 *
 * Why a module-level handle: the desktop state object (`startup/main-process-state.ts`) and
 * the window composition root that forwards its stores into `registerCoreHandlers` are
 * outside this slice's writable files, so the observer installs the instance here and the
 * readers below take it back: the IPC registrar (channels + catalog) and the quit-time cache
 * flush. One process observes one pi store, exactly like the four `state.*Usage` fields it
 * mirrors.
 *
 * `null` is a real state — a test, or a build that never ran the observer — and every reader
 * treats it as "no pi channels / nothing to flush" rather than creating a store on demand.
 */
let installedStore: PiUsageStore | null = null

export function installPiUsageStore(
  store: Pick<Store, 'getRepos' | 'getAllWorktreeMeta'>
): PiUsageStore {
  installedStore = new PiUsageStore(store)
  return installedStore
}

export function getInstalledPiUsageStore(): PiUsageStore | null {
  return installedStore
}
