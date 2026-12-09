import React, { useMemo } from 'react'
import { ChevronDown, ChevronRight, MoonStar } from 'lucide-react'
import { translate } from '@/i18n/i18n'
import { useWorktreeMap } from '../../store/selectors'
import type {
  Metric,
  UnifiedProjectGroup,
  UnifiedSessionRow,
  UnifiedWorktreeRow
} from './resource-usage-merge-types'
import {
  selectArchivedSessionRelease,
  type ArchivedSessionRelease
} from './resource-usage-archived-sessions'
import { MetricPair, ROW_TRAILING_GUTTER_CLS, formatMemory } from './resource-usage-metrics'
import { WorktreeRow } from './resource-usage-session-rows'

export type SortOption = 'memory' | 'cpu' | 'name'

// ─── Sorting ────────────────────────────────────────────────────────

function compareMetricDesc(a: Metric, b: Metric): number {
  // Why: null metrics (remote rows) sort last regardless of direction so they don't pollute the "biggest consumers" view.
  if (a === null && b === null) {
    return 0
  }
  if (a === null) {
    return 1
  }
  if (b === null) {
    return -1
  }
  return b - a
}

function sortWorktrees(list: UnifiedWorktreeRow[], sort: SortOption): UnifiedWorktreeRow[] {
  const copy = [...list]
  if (sort === 'memory') {
    copy.sort((a, b) => compareMetricDesc(a.memory, b.memory))
  } else if (sort === 'cpu') {
    copy.sort((a, b) => compareMetricDesc(a.cpu, b.cpu))
  } else {
    copy.sort((a, b) => a.worktreeName.localeCompare(b.worktreeName))
  }
  return copy
}

function sortProjectGroups(groups: UnifiedProjectGroup[], sort: SortOption): UnifiedProjectGroup[] {
  const copy = [...groups]
  if (sort === 'memory') {
    copy.sort((a, b) => compareMetricDesc(a.memory, b.memory))
  } else if (sort === 'cpu') {
    copy.sort((a, b) => compareMetricDesc(a.cpu, b.cpu))
  } else {
    copy.sort((a, b) => a.repoName.localeCompare(b.repoName))
  }
  return copy
}

/**
 * One repo keeps its two lists apart: an archived workspace is finished work whose sessions were
 * never stopped, so it must not be read as an active consumer sitting next to live ones (#208).
 * Its samples are summed separately for the same reason — a total that mixes them answers a
 * different question than "what is running now".
 */
type SortedRepoGroup = UnifiedProjectGroup & {
  activeWorktrees: UnifiedWorktreeRow[]
  archivedWorktrees: UnifiedWorktreeRow[]
  archivedMemory: number | null
  /** Non-null only when there is something to stop; drives the section's release button (#208). */
  archivedRelease: ArchivedSessionRelease | null
}

function splitByArchive(worktrees: UnifiedWorktreeRow[]): {
  activeWorktrees: UnifiedWorktreeRow[]
  archivedWorktrees: UnifiedWorktreeRow[]
  archivedMemory: number | null
  archivedRelease: ArchivedSessionRelease | null
} {
  const activeWorktrees: UnifiedWorktreeRow[] = []
  const archivedWorktrees: UnifiedWorktreeRow[] = []
  let archivedMemory: number | null = null
  for (const worktree of worktrees) {
    if (!worktree.isArchived) {
      activeWorktrees.push(worktree)
      continue
    }
    archivedWorktrees.push(worktree)
    if (worktree.memory !== null) {
      archivedMemory = (archivedMemory ?? 0) + worktree.memory
    }
  }
  return {
    activeWorktrees,
    archivedWorktrees,
    archivedMemory,
    archivedRelease: selectArchivedSessionRelease(archivedWorktrees)
  }
}

// ─── Repo + worktree tree ───────────────────────────────────────────

export function ResourceTree({
  repos,
  sortOption,
  collapsedRepos,
  toggleRepo,
  collapsedWorktrees,
  activeWorktreeId,
  toggleWorktree,
  navigateToWorktree,
  navigateToTab,
  onDelete,
  onKillSession,
  onReleaseArchivedSessions
}: {
  repos: UnifiedProjectGroup[]
  sortOption: SortOption
  collapsedRepos: Set<string>
  toggleRepo: (repoId: string) => void
  collapsedWorktrees: Set<string>
  activeWorktreeId: string | null
  toggleWorktree: (worktreeId: string) => void
  navigateToWorktree: (worktreeId: string) => void
  navigateToTab: (tabId: string, paneKey: string | null) => void
  onDelete: (worktreeId: string) => void
  onKillSession: (session: UnifiedSessionRow) => void
  onReleaseArchivedSessions: (request: ArchivedSessionRelease) => void
}): React.JSX.Element {
  const worktreeById = useWorktreeMap()

  const sortedRepos = useMemo(() => {
    const grouped = sortProjectGroups(repos, sortOption)
    return grouped.map((repo): SortedRepoGroup => {
      const worktrees = sortWorktrees(repo.worktrees, sortOption)
      return { ...repo, worktrees, ...splitByArchive(worktrees) }
    })
  }, [repos, sortOption])

  const renderWorktree = (wt: UnifiedWorktreeRow): React.JSX.Element => {
    const storeRecord = worktreeById.get(wt.worktreeId) ?? null
    return (
      <WorktreeRow
        key={wt.worktreeId}
        worktree={wt}
        storeRecord={storeRecord}
        activeWorktreeId={activeWorktreeId}
        isCollapsed={collapsedWorktrees.has(wt.worktreeId)}
        onToggle={() => toggleWorktree(wt.worktreeId)}
        onNavigate={() => navigateToWorktree(wt.worktreeId)}
        onDelete={() => onDelete(wt.worktreeId)}
        onKillSession={onKillSession}
        navigateToTab={navigateToTab}
      />
    )
  }

  const renderWorktreeList = (group: SortedRepoGroup): React.JSX.Element => {
    // Why a local binding: the confirmation needs exactly the request this section renders, and a
    // non-null assertion inside the click handler would be the one place they could drift apart.
    const release = group.archivedRelease
    return (
      <>
        {group.activeWorktrees.map(renderWorktree)}
        {group.archivedWorktrees.length > 0 && (
          <>
            <div
              className="flex items-center justify-between gap-2 border-t border-border/40 bg-muted/20 py-1 pl-3 pr-3"
              data-testid="resource-usage-archived-divider"
            >
              <span className="text-[9px] font-semibold uppercase tracking-wide text-muted-foreground/70">
                {translate(
                  'components.status.bar.resource-manager.archived',
                  'Archived workspaces'
                )}
              </span>
              <span className="flex items-center gap-1">
                {/* Why nullable: a row without a local sample (SSH) must not make the group read as 0 B. */}
                {group.archivedMemory !== null && (
                  <span className="text-[10px] tabular-nums text-muted-foreground/70">
                    {formatMemory(group.archivedMemory)}
                  </span>
                )}
                {release && (
                  <button
                    type="button"
                    onClick={() => onReleaseArchivedSessions(release)}
                    className="rounded p-0.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                    aria-label={translate(
                      'components.status.bar.resource-manager.releaseButton',
                      'Release the sessions these archived workspaces still hold'
                    )}
                  >
                    <MoonStar className="size-3" aria-hidden />
                  </button>
                )}
              </span>
            </div>
            {group.archivedWorktrees.map(renderWorktree)}
          </>
        )}
      </>
    )
  }

  if (sortedRepos.length === 1) {
    return <>{renderWorktreeList(sortedRepos[0])}</>
  }

  return (
    <>
      {sortedRepos.map((group) => {
        const repoCollapsed = collapsedRepos.has(group.repoId)
        return (
          <div key={group.repoId} className="border-b border-border/50 last:border-b-0">
            <div className="flex items-center">
              <button
                type="button"
                onClick={() => toggleRepo(group.repoId)}
                className="pl-2 py-2 pr-0.5 transition-colors hover:bg-muted/50"
                aria-label={
                  repoCollapsed
                    ? translate(
                        'auto.components.status.bar.ResourceUsageStatusSegment.b12e31dfcb',
                        'Expand repo'
                      )
                    : translate(
                        'auto.components.status.bar.ResourceUsageStatusSegment.73a3fd68a9',
                        'Collapse repo'
                      )
                }
              >
                {repoCollapsed ? (
                  <ChevronRight className="h-3 w-3 text-muted-foreground" />
                ) : (
                  <ChevronDown className="h-3 w-3 text-muted-foreground" />
                )}
              </button>
              <div className="flex-1 min-w-0 py-2 pr-3 flex items-center justify-between gap-2">
                <span className="flex items-center gap-1.5 min-w-0">
                  <span className="text-[11px] font-semibold uppercase tracking-wide truncate text-muted-foreground">
                    {group.repoName}
                  </span>
                  {group.hasRemoteChildren && (
                    <span className="shrink-0 text-[9px] uppercase tracking-wide text-muted-foreground/70">
                      {translate(
                        'auto.components.status.bar.ResourceUsageStatusSegment.21cacb16d1',
                        '· remote'
                      )}
                    </span>
                  )}
                </span>
                <div className="flex items-center gap-2 shrink-0">
                  <MetricPair cpu={group.cpu} memory={group.memory} />
                  <span className={ROW_TRAILING_GUTTER_CLS} aria-hidden />
                </div>
              </div>
            </div>

            {!repoCollapsed && (
              <div className="border-t border-border/30">{renderWorktreeList(group)}</div>
            )}
          </div>
        )
      })}
    </>
  )
}
