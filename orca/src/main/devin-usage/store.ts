/**
 * Persistence, rollups and the snapshot reads the IPC layer serves for Devin
 * usage. Same installed-store seam as pi: `initDevinUsagePath(userDataDir)` is
 * called by the startup observer, `installDevinUsageStore` hands the instance
 * to the IPC registrar and the quit-time flush, and `enabled` defaults to
 * `false` — scanning Devin transcripts is opt-in.
 */
import { join } from 'node:path'
import type {
  DevinUsageBreakdownKind,
  DevinUsageBreakdownRow,
  DevinUsageDailyPoint,
  DevinUsageRange,
  DevinUsageScope,
  DevinUsageSessionRow,
  DevinUsageSnapshot,
  DevinUsageSummary
} from '../../shared/devin-usage-types'
import type { Store } from '../persistence'
import { UsageProviderStoreLifecycle } from '../usage/usage-provider-store-lifecycle'
import { filterUsageDaily, filterUsageSessions } from '../usage/usage-scope-filters'
import { scanDevinUsageFiles } from './devin-usage-scanner'
import {
  getDefaultDevinUsageState,
  normalizeDevinUsageState
} from './persisted-state-normalization'
import {
  buildDevinUsageBreakdownRows,
  buildDevinUsageDailyPoints,
  buildDevinUsageRecentSessions,
  buildDevinUsageSummary
} from './snapshot-rollups'
import type { DevinUsageDailyAggregate, DevinUsagePersistedState, DevinUsageSession } from './types'
import { resolveDevinUsageRoots } from './devin-usage-paths'

let devinUsageFile: string | null = null

export function initDevinUsagePath(userDataDir: string): void {
  devinUsageFile = join(userDataDir, 'orca-devin-usage.json')
}

function resolveDevinUsageFile(): string {
  if (!devinUsageFile) {
    throw new Error('devin usage cache path is unset; call initDevinUsagePath(userDataDir) first')
  }
  return devinUsageFile
}

export class DevinUsageStore extends UsageProviderStoreLifecycle<
  'processedFiles',
  DevinUsagePersistedState,
  'hasAnyDevinData'
> {
  constructor(store: Pick<Store, 'getRepos' | 'getAllWorktreeMeta'>) {
    const roots = resolveDevinUsageRoots()
    super(store, {
      logTag: '[devin-usage]',
      resolveCacheFile: resolveDevinUsageFile,
      createDefaultState: getDefaultDevinUsageState,
      normalizeState: normalizeDevinUsageState,
      sourceKey: 'processedFiles',
      dataPresenceKey: 'hasAnyDevinData',
      scan: (worktrees, previous) =>
        scanDevinUsageFiles(worktrees, previous, {
          transcriptDirs: roots.transcriptDirs,
          sessionsDbPath: roots.sessionsDbPath
        })
    })
  }

  getCachedDailyAggregates(): readonly DevinUsageDailyAggregate[] {
    return this.state.dailyAggregates
  }

  getSnapshot(
    scope: DevinUsageScope,
    range: DevinUsageRange,
    recentSessionLimit = 10
  ): DevinUsageSnapshot {
    const daily = this.getFilteredDaily(scope, range)
    const sessions = this.getFilteredSessions(scope, range)
    return {
      scanState: this.getScanState(),
      summary: buildDevinUsageSummary(scope, range, daily, sessions),
      daily: buildDevinUsageDailyPoints(daily),
      modelBreakdown: buildDevinUsageBreakdownRows('model', scope, daily, sessions),
      projectBreakdown: buildDevinUsageBreakdownRows('project', scope, daily, sessions),
      recentSessions: buildDevinUsageRecentSessions(sessions, recentSessionLimit)
    }
  }

  async getSummary(scope: DevinUsageScope, range: DevinUsageRange): Promise<DevinUsageSummary> {
    await this.refresh(false)
    return this.buildSummary(scope, range)
  }

  async getDaily(scope: DevinUsageScope, range: DevinUsageRange): Promise<DevinUsageDailyPoint[]> {
    await this.refresh(false)
    return buildDevinUsageDailyPoints(this.getFilteredDaily(scope, range))
  }

  async getBreakdown(
    scope: DevinUsageScope,
    range: DevinUsageRange,
    kind: DevinUsageBreakdownKind
  ): Promise<DevinUsageBreakdownRow[]> {
    await this.refresh(false)
    return this.buildBreakdown(scope, range, kind)
  }

  async getRecentSessions(
    scope: DevinUsageScope,
    range: DevinUsageRange,
    limit = 10
  ): Promise<DevinUsageSessionRow[]> {
    await this.refresh(false)
    return buildDevinUsageRecentSessions(this.getFilteredSessions(scope, range), limit)
  }

  private buildSummary(scope: DevinUsageScope, range: DevinUsageRange): DevinUsageSummary {
    return buildDevinUsageSummary(
      scope,
      range,
      this.getFilteredDaily(scope, range),
      this.getFilteredSessions(scope, range)
    )
  }

  private buildBreakdown(
    scope: DevinUsageScope,
    range: DevinUsageRange,
    kind: DevinUsageBreakdownKind
  ): DevinUsageBreakdownRow[] {
    return buildDevinUsageBreakdownRows(
      kind,
      scope,
      this.getFilteredDaily(scope, range),
      this.getFilteredSessions(scope, range)
    )
  }

  private getFilteredDaily(
    scope: DevinUsageScope,
    range: DevinUsageRange
  ): DevinUsageDailyAggregate[] {
    return filterUsageDaily(this.state.dailyAggregates, scope, range)
  }

  private getFilteredSessions(scope: DevinUsageScope, range: DevinUsageRange): DevinUsageSession[] {
    return filterUsageSessions(this.state.sessions, scope, range)
  }
}

/**
 * The single Devin store instance for this process — the same install seam
 * `pi-usage/store.ts` documents: the state object and window composition root
 * are outside this slice, so the observer installs and readers take it back.
 */
let installedStore: DevinUsageStore | null = null

export function installDevinUsageStore(
  store: Pick<Store, 'getRepos' | 'getAllWorktreeMeta'>
): DevinUsageStore {
  installedStore = new DevinUsageStore(store)
  return installedStore
}

export function getInstalledDevinUsageStore(): DevinUsageStore | null {
  return installedStore
}
