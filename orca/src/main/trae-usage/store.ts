/**
 * Persistence, rollups and the snapshot reads the IPC layer serves for Trae
 * usage. Same installed-store seam as CodeBuddy: `initTraeUsagePath(userDataDir)`
 * is called by the startup observer, `installTraeUsageStore` hands the instance
 * to the IPC registrar and the quit-time flush, and `enabled` defaults to
 * `false` — scanning Trae rollouts is opt-in.
 */
import { join } from 'node:path'
import type {
  TraeUsageBreakdownKind,
  TraeUsageBreakdownRow,
  TraeUsageDailyPoint,
  TraeUsageRange,
  TraeUsageScope,
  TraeUsageSessionRow,
  TraeUsageSnapshot,
  TraeUsageSummary
} from '../../shared/trae-usage-types'
import type { Store } from '../persistence'
import { UsageProviderStoreLifecycle } from '../usage/usage-provider-store-lifecycle'
import { filterUsageDaily, filterUsageSessions } from '../usage/usage-scope-filters'
import { scanTraeUsageFiles } from './trae-usage-scanner'
import { getDefaultTraeUsageState, normalizeTraeUsageState } from './persisted-state-normalization'
import {
  buildTraeUsageBreakdownRows,
  buildTraeUsageDailyPoints,
  buildTraeUsageRecentSessions,
  buildTraeUsageSummary
} from './snapshot-rollups'
import type {
  TraeUsageDailyAggregate,
  TraeUsagePersistedState,
  TraeUsageSession
} from './types'
import { resolveTraeSessionsDir } from './trae-session-discovery'

let traeUsageFile: string | null = null

export function initTraeUsagePath(userDataDir: string): void {
  traeUsageFile = join(userDataDir, 'orca-trae-usage.json')
}

function resolveTraeUsageFile(): string {
  if (!traeUsageFile) {
    throw new Error('trae usage cache path is unset; call initTraeUsagePath(userDataDir) first')
  }
  return traeUsageFile
}

export class TraeUsageStore extends UsageProviderStoreLifecycle<
  'processedFiles',
  TraeUsagePersistedState,
  'hasAnyTraeData'
> {
  constructor(store: Pick<Store, 'getRepos' | 'getAllWorktreeMeta'>) {
    super(store, {
      logTag: '[trae-usage]',
      resolveCacheFile: resolveTraeUsageFile,
      createDefaultState: getDefaultTraeUsageState,
      normalizeState: normalizeTraeUsageState,
      sourceKey: 'processedFiles',
      dataPresenceKey: 'hasAnyTraeData',
      scan: (worktrees, previous) =>
        scanTraeUsageFiles(worktrees, previous, {
          sessionsDir: resolveTraeSessionsDir()
        })
    })
  }

  getCachedDailyAggregates(): readonly TraeUsageDailyAggregate[] {
    return this.state.dailyAggregates
  }

  getSnapshot(
    scope: TraeUsageScope,
    range: TraeUsageRange,
    recentSessionLimit = 10
  ): TraeUsageSnapshot {
    const daily = this.getFilteredDaily(scope, range)
    const sessions = this.getFilteredSessions(scope, range)
    return {
      scanState: this.getScanState(),
      summary: buildTraeUsageSummary(scope, range, daily, sessions),
      daily: buildTraeUsageDailyPoints(daily),
      modelBreakdown: buildTraeUsageBreakdownRows('model', scope, daily, sessions),
      projectBreakdown: buildTraeUsageBreakdownRows('project', scope, daily, sessions),
      recentSessions: buildTraeUsageRecentSessions(sessions, recentSessionLimit)
    }
  }

  async getSummary(
    scope: TraeUsageScope,
    range: TraeUsageRange
  ): Promise<TraeUsageSummary> {
    await this.refresh(false)
    return this.buildSummary(scope, range)
  }

  async getDaily(
    scope: TraeUsageScope,
    range: TraeUsageRange
  ): Promise<TraeUsageDailyPoint[]> {
    await this.refresh(false)
    return buildTraeUsageDailyPoints(this.getFilteredDaily(scope, range))
  }

  async getBreakdown(
    scope: TraeUsageScope,
    range: TraeUsageRange,
    kind: TraeUsageBreakdownKind
  ): Promise<TraeUsageBreakdownRow[]> {
    await this.refresh(false)
    return this.buildBreakdown(scope, range, kind)
  }

  async getRecentSessions(
    scope: TraeUsageScope,
    range: TraeUsageRange,
    limit = 10
  ): Promise<TraeUsageSessionRow[]> {
    await this.refresh(false)
    return buildTraeUsageRecentSessions(this.getFilteredSessions(scope, range), limit)
  }

  private buildSummary(
    scope: TraeUsageScope,
    range: TraeUsageRange
  ): TraeUsageSummary {
    return buildTraeUsageSummary(
      scope,
      range,
      this.getFilteredDaily(scope, range),
      this.getFilteredSessions(scope, range)
    )
  }

  private buildBreakdown(
    scope: TraeUsageScope,
    range: TraeUsageRange,
    kind: TraeUsageBreakdownKind
  ): TraeUsageBreakdownRow[] {
    return buildTraeUsageBreakdownRows(
      kind,
      scope,
      this.getFilteredDaily(scope, range),
      this.getFilteredSessions(scope, range)
    )
  }

  private getFilteredDaily(
    scope: TraeUsageScope,
    range: TraeUsageRange
  ): TraeUsageDailyAggregate[] {
    return filterUsageDaily(this.state.dailyAggregates, scope, range)
  }

  private getFilteredSessions(
    scope: TraeUsageScope,
    range: TraeUsageRange
  ): TraeUsageSession[] {
    return filterUsageSessions(this.state.sessions, scope, range)
  }
}

/**
 * The single Trae store instance for this process — the same install seam
 * `codebuddy-usage/store.ts` documents: the state object and window composition
 * root are outside this slice, so the observer installs and readers take it back.
 */
let installedStore: TraeUsageStore | null = null

export function installTraeUsageStore(
  store: Pick<Store, 'getRepos' | 'getAllWorktreeMeta'>
): TraeUsageStore {
  installedStore = new TraeUsageStore(store)
  return installedStore
}

export function getInstalledTraeUsageStore(): TraeUsageStore | null {
  return installedStore
}
