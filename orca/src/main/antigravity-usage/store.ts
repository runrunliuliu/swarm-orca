/**
 * Persistence and the snapshot reads the IPC layer serves for Antigravity usage.
 *
 * **Not** here: the snapshot arithmetic. `antigravity-usage-rollups.ts` owns the summary, daily,
 * breakdown and recent-session builders (and the cost-source decision), for the same reason
 * `opencode-usage/snapshot-rollups.ts` exists: this file plus those builders exceeds the
 * repository's 300-line `max-lines` budget for a single `.ts` file, and the split follows a
 * question that is worth asking anyway — "what is stored and scanned" versus "what a read of
 * that state computes". So this file only loads/normalizes/persists the state, configures the
 * scan lifecycle, and assembles a snapshot out of the rollup functions.
 *
 * Written against the same contract as `src/main/pi-usage/store.ts` (which is the pattern this
 * source follows, not a file it changes): no `electron` import — the startup observer calls
 * `initAntigravityUsagePath(userDataDir)` — `enabled` defaults to **false**, a failed scan lands
 * in `lastScanError`, and every snapshot read goes through the same scope/range filters as the
 * other sources.
 *
 * **Partial scans are reported the same way pi reports them** (W8b-1): a conversation database
 * this scan could not read keeps its previous projection *and* is named in `lastScanError` until a
 * later scan reads it. See `PiUsageStore.getScanState` in `src/main/pi-usage/store.ts` — the rule is
 * one rule, implemented in both stores because the two providers publish their own scan-state
 * types; if you change it here, change it there.
 *
 * The one difference from pi: Antigravity never records a price for the models this build has
 * seen, so the money states are `provider` / `mixed` / `unknown` (no `estimated` — there is no
 * local price list to estimate from), and `estimatedCostUsd` stays `null` until the CLI writes a
 * `model_cost`.
 */
import { basename, join } from 'node:path'
import type {
  AntigravityUsageBreakdownKind,
  AntigravityUsageBreakdownRow,
  AntigravityUsageDailyPoint,
  AntigravityUsageRange,
  AntigravityUsageScope,
  AntigravityUsageSessionRow,
  AntigravityUsageSnapshot,
  AntigravityUsageSummary
} from '../../shared/antigravity-usage-types'
import type { Store } from '../persistence'
import { UsageProviderStoreLifecycle } from '../usage/usage-provider-store-lifecycle'
import {
  buildAntigravityUsageBreakdown,
  buildAntigravityUsageDaily,
  buildAntigravityUsageRecentSessions,
  buildAntigravityUsageSummary
} from './antigravity-usage-rollups'

/** Re-exported so a reader of the store finds the cost decision next to the snapshot reads. */
export { resolveAntigravityCostSource } from './antigravity-usage-rollups'
import {
  ANTIGRAVITY_USAGE_SCHEMA_VERSION,
  antigravityUsageProvider,
  type AntigravityUsagePersistedState
} from './antigravity-usage-provider'

let antigravityUsageFile: string | null = null

export function initAntigravityUsagePath(userDataDir: string): void {
  antigravityUsageFile = join(userDataDir, 'orca-antigravity-usage.json')
}

function resolveAntigravityUsageFile(): string {
  if (!antigravityUsageFile) {
    throw new Error(
      'antigravity usage cache path is unset; call initAntigravityUsagePath(userDataDir) first'
    )
  }
  return antigravityUsageFile
}

export function getDefaultAntigravityUsageState(): AntigravityUsagePersistedState {
  return {
    schemaVersion: ANTIGRAVITY_USAGE_SCHEMA_VERSION,
    worktreeFingerprint: null,
    processedDatabases: [],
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

export function normalizeAntigravityUsageState(
  state: AntigravityUsagePersistedState
): AntigravityUsagePersistedState {
  if (state.schemaVersion !== ANTIGRAVITY_USAGE_SCHEMA_VERSION) {
    // Why: a projection from another schema cannot be trusted; rescan, keep the opt-in.
    const defaults = getDefaultAntigravityUsageState()
    return {
      ...defaults,
      scanState: { ...defaults.scanState, enabled: state.scanState?.enabled ?? false }
    }
  }
  return {
    ...state,
    processedDatabases: (state.processedDatabases ?? []).map((database) => ({
      ...database,
      workspaceUris: database.workspaceUris ?? [],
      lastGenerationIndex: database.lastGenerationIndex ?? -1,
      // The schema bump is what turns a cache written by the row-resume era into a full re-read;
      // these four fields are the change signature", and a cache that predates them cannot be
      // compared at all, so it is read once instead of trusted.
      databaseSize: database.databaseSize ?? -1,
      databaseMtimeMs: database.databaseMtimeMs ?? -1,
      walSize: database.walSize ?? -1,
      walMtimeMs: database.walMtimeMs ?? -1,
      generations: database.generations ?? []
    })),
    sessions: state.sessions ?? [],
    dailyAggregates: state.dailyAggregates ?? []
  }
}

export class AntigravityUsageStore extends UsageProviderStoreLifecycle<
  'processedDatabases',
  AntigravityUsagePersistedState,
  'hasAnyAntigravityData'
> {
  /**
   * The last scan's unreadable conversation databases, if any. Not persisted: it describes *this*
   * process's last attempt, and the projection that survived is already in the cached state.
   * Same field, same purpose as `PiUsageStore.fileReadError`.
   */
  private databaseReadError: string | null = null

  constructor(store: Pick<Store, 'getRepos' | 'getAllWorktreeMeta'>) {
    super(store, {
      logTag: '[antigravity-usage]',
      resolveCacheFile: resolveAntigravityUsageFile,
      createDefaultState: getDefaultAntigravityUsageState,
      normalizeState: normalizeAntigravityUsageState,
      sourceKey: 'processedDatabases',
      dataPresenceKey: 'hasAnyAntigravityData',
      // Why wrap the provider scan: the lifecycle owns `lastScanError` and clears it after a scan
      // that did not throw, but "one database was unreadable" is a *successful* scan whose result
      // is partial (that database's previous projection was kept). The wrapper collects those
      // databases so `getScanState` below can say so instead of reporting a clean scan. Mirror of
      // `PiUsageStore`'s constructor in `src/main/pi-usage/store.ts`.
      scan: async (worktrees, previous) => {
        this.databaseReadError = null
        const unreadable: string[] = []
        const result = await antigravityUsageProvider.scan(worktrees, previous, {
          onDatabaseUnreadable: (path) => unreadable.push(basename(path))
        })
        this.databaseReadError =
          unreadable.length > 0
            ? `could not read ${unreadable.length} Antigravity conversation database(s): ${unreadable.join(', ')}`
            : null
        return result
      }
    })
  }

  /**
   * Why the override: the base method builds the public scan state from `state.scanState`, and the
   * lifecycle resets that field on success — so a partial scan would look perfect. A real scan
   * error still wins when both exist: it explains more about this attempt than a database list.
   * Mirror of `PiUsageStore.getScanState`.
   */
  override getScanState() {
    const state = super.getScanState()
    return this.databaseReadError
      ? { ...state, lastScanError: state.lastScanError ?? this.databaseReadError }
      : state
  }

  getSnapshot(
    scope: AntigravityUsageScope,
    range: AntigravityUsageRange,
    recentSessionLimit = 10
  ): AntigravityUsageSnapshot {
    return {
      scanState: this.getScanState(),
      summary: buildAntigravityUsageSummary(this.state, scope, range),
      daily: buildAntigravityUsageDaily(this.state, scope, range),
      modelBreakdown: buildAntigravityUsageBreakdown(this.state, scope, range, 'model'),
      projectBreakdown: buildAntigravityUsageBreakdown(this.state, scope, range, 'project'),
      recentSessions: buildAntigravityUsageRecentSessions(
        this.state,
        scope,
        range,
        recentSessionLimit
      )
    }
  }

  async getSummary(
    scope: AntigravityUsageScope,
    range: AntigravityUsageRange
  ): Promise<AntigravityUsageSummary> {
    await this.refresh(false)
    return buildAntigravityUsageSummary(this.state, scope, range)
  }

  async getDaily(
    scope: AntigravityUsageScope,
    range: AntigravityUsageRange
  ): Promise<AntigravityUsageDailyPoint[]> {
    await this.refresh(false)
    return buildAntigravityUsageDaily(this.state, scope, range)
  }

  async getBreakdown(
    scope: AntigravityUsageScope,
    range: AntigravityUsageRange,
    kind: AntigravityUsageBreakdownKind
  ): Promise<AntigravityUsageBreakdownRow[]> {
    await this.refresh(false)
    return buildAntigravityUsageBreakdown(this.state, scope, range, kind)
  }

  async getRecentSessions(
    scope: AntigravityUsageScope,
    range: AntigravityUsageRange,
    limit = 10
  ): Promise<AntigravityUsageSessionRow[]> {
    await this.refresh(false)
    return buildAntigravityUsageRecentSessions(this.state, scope, range, limit)
  }
}

/**
 * The single Antigravity store instance for this process, installed by
 * `startup/main-process-observers.ts` and read back by the IPC registrar.
 *
 * Same seam and same reasoning as `installPiUsageStore`: the desktop state object and the
 * window composition root that forwards its stores are outside this slice's writable files, so
 * the observer installs the instance here instead of adding a `state.*Usage` field. `null` is a
 * real state (a test, or a build that never ran the observer) and every reader treats it as "no
 * antigravity channels" rather than creating a store on demand.
 */
let installedStore: AntigravityUsageStore | null = null

export function installAntigravityUsageStore(
  store: Pick<Store, 'getRepos' | 'getAllWorktreeMeta'>
): AntigravityUsageStore {
  installedStore = new AntigravityUsageStore(store)
  return installedStore
}

export function getInstalledAntigravityUsageStore(): AntigravityUsageStore | null {
  return installedStore
}
