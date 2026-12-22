import { Loader2 } from 'lucide-react'
import { useNow } from '@/hooks/use-now'
import { translate } from '@/i18n/i18n'
import { useAppStore } from '@/store'
import { openAttachedWorkspace } from '@/lib/linear-issue-workspace-open'
import { projectTaskList } from '@/lib/task-workbench/task-list'
import { selectTaskWorkbenchUsage } from '@/lib/task-workbench/task-workbench-usage'
import { selectProviders } from '@/lib/task-workbench/task-workbench-usage-providers'
import {
  worktreeUsageKey,
  type UsageBreakdownRow
} from '@/lib/task-workbench/task-workbench-selector-types'
import {
  getWorktreeExecutionHostId,
  LOCAL_EXECUTION_HOST_ID
} from '../../../../shared/execution-host'
import type { TaskPageComposerActionsModel } from '../use-task-page-composer-actions'
import { taskTrackers } from './task-trackers'
import { TaskGroups } from './TaskGroups'
import { PaginationBar } from './PaginationBar'
import { TaskRowAutoEvolveBlockedBadge } from '../auto-evolve-center/AutoEvolveBlockedRowBadges'

export function TaskListView({
  model,
  search
}: {
  model: TaskPageComposerActionsModel
  search: string
}): React.JSX.Element {
  const enabled = useAppStore(
    (s) =>
      !!(
        s.claudeUsageScanState?.enabled ||
        s.codexUsageScanState?.enabled ||
        s.openCodeUsageScanState?.enabled ||
        s.museUsageScanState?.enabled
      )
  )
  const claude = useAppStore((s) => s.claudeUsageProjectBreakdown)
  const codex = useAppStore((s) => s.codexUsageProjectBreakdown)
  const opencode = useAppStore((s) => s.openCodeUsageProjectBreakdown)
  const muse = useAppStore((s) => s.museUsageProjectBreakdown)
  const now = useNow(60000)
  const { repoMap, linearAttachmentWorkspaces, taskSource, repoSelection, taskAgents } = model
  const rows = projectTaskList(
    taskTrackers(model),
    linearAttachmentWorkspaces,
    repoMap,
    taskAgents,
    repoSelection,
    now
  )
  const query = search.trim().toLowerCase()
  const visible = query
    ? rows.filter((row) =>
        [
          row.title,
          row.source,
          row.projectName,
          row.branch,
          row.summary,
          ...row.workspaces.map((w) => w.displayName)
        ]
          .filter((field): field is string => !!field)
          .some((field) => field.toLowerCase().includes(query))
      )
    : rows
  const ids = visible.flatMap((row) => row.workspaces.map((w) => w.id))
  const providers = selectProviders(ids, claude, codex, opencode, muse).map(
    ({ provider, rows }) => {
      const byKey = new Map<string, UsageBreakdownRow[]>()
      for (const row of rows) {
        const entries = byKey.get(row.key) ?? []
        entries.push(row)
        byKey.set(row.key, entries)
      }
      return { provider, byKey }
    }
  )
  const shared = new Set<string>()
  const seen = new Set<string>()
  for (const id of ids) {
    if (seen.has(id)) {
      shared.add(id)
    }
    seen.add(id)
  }
  const loading = {
    github: model.tasksLoading,
    gitlab: model.gitlabLoading,
    linear: model.activeLinearIssueLoading,
    jira: model.jiraLoading
  }[taskSource]
  const error = {
    github:
      model.tasksError ||
      (model.githubUnavailable
        ? translate(
            'auto.components.TaskPage.75a38d7df8',
            'GitHub data is temporarily unavailable. Its API may be down, rate-limited, or unreachable. Please try again shortly.'
          )
        : model.failedCount > 0
          ? `${model.failedCount} ${translate('auto.components.TaskPage.d1766fd62d', 'projects failed to load')}`
          : null),
    gitlab: model.gitlabError,
    linear: model.activeLinearIssueError,
    jira: model.jiraError?.title
  }[taskSource]
  return (
    <>
      {loading && <Loader2 className="size-4 animate-spin" />}
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
      <TaskGroups
        banner={
          taskSource === 'github' &&
          model.unresolvedSourceRepos.length > 0 && (
            <p
              role="status"
              className="max-h-16 overflow-y-auto scrollbar-sleek text-xs text-muted-foreground"
            >
              {translate(
                'auto.components.TaskPage.noGithubSourceDetected',
                'No GitHub source detected for'
              )}{' '}
              {model.unresolvedSourceRepos.map((repo) => repo.label).join(', ')}
            </p>
          )
        }
        rows={visible}
        now={now}
        openWorkspace={openAttachedWorkspace}
        badge={(row) => <TaskRowAutoEvolveBlockedBadge row={row} />}
        cost={({ workspaces }) => {
          if (!workspaces.length || workspaces.some((w) => shared.has(w.id))) {
            return null
          }
          const worktreeIds = workspaces.map((w) => w.id)
          const { spend } = selectTaskWorkbenchUsage({
            enabled,
            providers: providers.map(({ provider, byKey }) => ({
              provider,
              rows: worktreeIds.flatMap((id) => byKey.get(worktreeUsageKey(id)) ?? [])
            })),
            attribution: null,
            remote: workspaces.some(
              (w) =>
                getWorktreeExecutionHostId(w, repoMap.get(w.repoId)) !== LOCAL_EXECUTION_HOST_ID
            ),
            worktreeIds
          })
          return spend.kind === 'available' ? spend.costUsd : null
        }}
      />
      {taskSource === 'github' && model.totalPages > 1 && (
        <PaginationBar
          currentPage={model.currentPage}
          totalPages={model.totalPages}
          loadingTarget={model.loadingTargetPage}
          onPageChange={(page) => {
            model.pendingGithubScrollRestoreRef.current = null
            model.githubListScrollTopRef.current = 0
            if (model.pages[page]) {
              model.currentPageRef.current = page
              model.setCurrentPage(page)
            } else {
              void model.handleLoadNextPage(page)
            }
          }}
        />
      )}
      {taskSource === 'linear' && model.showLinearIssuePagination && (
        <PaginationBar
          currentPage={model.visibleLinearIssuePage}
          totalPages={model.linearIssueTotalPages}
          loadingTarget={model.activeLinearIssueLoadingTargetPage}
          onPageChange={model.handleLinearIssuePageChange}
        />
      )}
    </>
  )
}
