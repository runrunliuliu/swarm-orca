/**
 * Persistence, rollups and the snapshot reads the IPC layer serves for Codebuddy
 * usage. Same installed-store seam as pi: `initCodebuddyUsagePath(userDataDir)` is
 * called by the startup observer, `installCodebuddyUsageStore` hands the instance
 * to the IPC registrar and the quit-time flush, and `enabled` defaults to
 * `false` — scanning Codebuddy transcripts is opt-in.
 */
import { join } from 'node:path'
import type {
  CodebuddyUsageBreakdownKind,
  CodebuddyUsageBreakdownRow,
  CodebuddyUsageDailyPoint,
  CodebuddyUsageRange,
  CodebuddyUsageScope,
  CodebuddyUsageSessionRow,
  CodebuddyUsageSnapshot,
  CodebuddyUsageSummary
} from '../../shared/codebuddy-usage-types'
import type { Store } from '../persistence'
import { UsageProviderStoreLifecycle } from '../usage/usage-provider-store-lifecycle'
import { filterUsageDaily, filterUsageSessions } from '../usage/usage-scope-filters'
import { scanCodebuddyUsageFiles } from './codebuddy-usage-scanner'
import {
  getDefaultCodebuddyUsageState,
  normalizeCodebuddyUsageState
} from './persisted-state-normalization'
import {
  buildCodebuddyUsageBreakdownRows,
  buildCodebuddyUsageDailyPoints,
  buildCodebuddyUsageRecentSessions,
  buildCodebuddyUsageSummary
} from './snapshot-rollups'
import type {
  CodebuddyUsageDailyAggregate,
  CodebuddyUsagePersistedState,
  CodebuddyUsageSession
} from './types'
import { resolveCodebuddyProjectsDir } from './codebuddy-session-discovery'

let codebuddyUsageFile: string | null = null

export function initCodebuddyUsagePath(userDataDir: string): void {
  codebuddyUsageFile = join(userDataDir, 'orca-codebuddy-usage.json')
}

function resolveCodebuddyUsageFile(): string {
  if (!codebuddyUsageFile) {
    throw new Error(
      'codebuddy usage cache path is unset; call initCodebuddyUsagePath(userDataDir) first'
    )
  }
  return codebuddyUsageFile
}

export class CodebuddyUsageStore extends UsageProviderStoreLifecycle<
  'processedFiles',
  CodebuddyUsagePersistedState,
  'hasAnyCodebuddyData'
> {
  constructor(store: Pick<Store, 'getRepos' | 'getAllWorktreeMeta'>) {
    super(store, {
      logTag: '[codebuddy-usage]',
      resolveCacheFile: resolveCodebuddyUsageFile,
      createDefaultState: getDefaultCodebuddyUsageState,
      normalizeState: normalizeCodebuddyUsageState,
      sourceKey: 'processedFiles',
      dataPresenceKey: 'hasAnyCodebuddyData',
      scan: (worktrees, previous) =>
        scanCodebuddyUsageFiles(worktrees, previous, {
          projectsDir: resolveCodebuddyProjectsDir()
        })
    })
  }

  getCachedDailyAggregates(): readonly CodebuddyUsageDailyAggregate[] {
    return this.state.dailyAggregates
  }

  getSnapshot(
    scope: CodebuddyUsageScope,
    range: CodebuddyUsageRange,
    recentSessionLimit = 10
  ): CodebuddyUsageSnapshot {
    const daily = this.getFilteredDaily(scope, range)
    const sessions = this.getFilteredSessions(scope, range)
    return {
      scanState: this.getScanState(),
      summary: buildCodebuddyUsageSummary(scope, range, daily, sessions),
      daily: buildCodebuddyUsageDailyPoints(daily),
      modelBreakdown: buildCodebuddyUsageBreakdownRows('model', scope, daily, sessions),
      projectBreakdown: buildCodebuddyUsageBreakdownRows('project', scope, daily, sessions),
      recentSessions: buildCodebuddyUsageRecentSessions(sessions, recentSessionLimit)
    }
  }

  async getSummary(
    scope: CodebuddyUsageScope,
    range: CodebuddyUsageRange
  ): Promise<CodebuddyUsageSummary> {
    await this.refresh(false)
    return this.buildSummary(scope, range)
  }

  async getDaily(
    scope: CodebuddyUsageScope,
    range: CodebuddyUsageRange
  ): Promise<CodebuddyUsageDailyPoint[]> {
    await this.refresh(false)
    return buildCodebuddyUsageDailyPoints(this.getFilteredDaily(scope, range))
  }

  async getBreakdown(
    scope: CodebuddyUsageScope,
    range: CodebuddyUsageRange,
    kind: CodebuddyUsageBreakdownKind
  ): Promise<CodebuddyUsageBreakdownRow[]> {
    await this.refresh(false)
    return this.buildBreakdown(scope, range, kind)
  }

  async getRecentSessions(
    scope: CodebuddyUsageScope,
    range: CodebuddyUsageRange,
    limit = 10
  ): Promise<CodebuddyUsageSessionRow[]> {
    await this.refresh(false)
    return buildCodebuddyUsageRecentSessions(this.getFilteredSessions(scope, range), limit)
  }

  private buildSummary(
    scope: CodebuddyUsageScope,
    range: CodebuddyUsageRange
  ): CodebuddyUsageSummary {
    return buildCodebuddyUsageSummary(
      scope,
      range,
      this.getFilteredDaily(scope, range),
      this.getFilteredSessions(scope, range)
    )
  }

  private buildBreakdown(
    scope: CodebuddyUsageScope,
    range: CodebuddyUsageRange,
    kind: CodebuddyUsageBreakdownKind
  ): CodebuddyUsageBreakdownRow[] {
    return buildCodebuddyUsageBreakdownRows(
      kind,
      scope,
      this.getFilteredDaily(scope, range),
      this.getFilteredSessions(scope, range)
    )
  }

  private getFilteredDaily(
    scope: CodebuddyUsageScope,
    range: CodebuddyUsageRange
  ): CodebuddyUsageDailyAggregate[] {
    return filterUsageDaily(this.state.dailyAggregates, scope, range)
  }

  private getFilteredSessions(
    scope: CodebuddyUsageScope,
    range: CodebuddyUsageRange
  ): CodebuddyUsageSession[] {
    return filterUsageSessions(this.state.sessions, scope, range)
  }
}

/**
 * The single Codebuddy store instance for this process — the same install seam
 * `pi-usage/store.ts` documents: the state object and window composition root
 * are outside this slice, so the observer installs and readers take it back.
 */
let installedStore: CodebuddyUsageStore | null = null

export function installCodebuddyUsageStore(
  store: Pick<Store, 'getRepos' | 'getAllWorktreeMeta'>
): CodebuddyUsageStore {
  installedStore = new CodebuddyUsageStore(store)
  return installedStore
}

export function getInstalledCodebuddyUsageStore(): CodebuddyUsageStore | null {
  return installedStore
}
