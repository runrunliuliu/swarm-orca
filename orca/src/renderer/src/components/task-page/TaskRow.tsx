import type { ReactNode } from 'react'
import { Bot, Diamond, Folders } from 'lucide-react'
import { AgentStateDot, agentStateLabel } from '@/components/AgentStateDot'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { translate } from '@/i18n/i18n'
import { formatCompactDuration } from '@/lib/agent-row-decay-state'
import type { TaskListRow } from '@/lib/task-workbench/task-list'
import type { Worktree } from '../../../../shared/worktree/types'

export type TaskRowProps = {
  row: TaskListRow
  cost: (row: TaskListRow) => number | null
  badge?: (row: TaskListRow) => ReactNode
  action?: (row: TaskListRow) => ReactNode
  openWorkspace: (w: Worktree) => void
  /** Render clock, shared with the projection so ages and durations agree. */
  now: number
}

/** `2d` / `5h` age of a timestamp; sub-minute reads `now` rather than `0m`. */
function formatRowAge(at: number, now: number): string {
  const diff = Math.max(0, now - at)
  if (diff < 60_000) {
    return translate('auto.components.TaskPage.groups.now', 'now')
  }
  return formatCompactDuration(diff)
}

export function TaskRow({
  row,
  cost,
  badge,
  action,
  openWorkspace,
  now
}: TaskRowProps): React.JSX.Element {
  const { tracker, workspaces } = row
  const primary = workspaces[0]
  const open = () => openWorkspace(primary)
  const usd = cost(row)
  const details = translate('auto.components.TaskPage.groups.details', 'View details')
  const openLabel = translate('auto.components.TaskPage.groups.open', 'Open workspace')
  // Why tracker === null and not !linked: a workspace whose tracker sits on
  // another page keeps `linked: true` but still has no title here, so it gets
  // the same project · workspace + summary treatment as a local row.
  const untitled = tracker === null
  // A tracker-less main working tree would otherwise title itself "main" —
  // name the place instead and let the branch badge carry the ref.
  const workspaceName =
    untitled && row.isMainWorktree
      ? translate('auto.components.TaskPage.groups.mainWorkspace', 'Main workspace')
      : row.title
  const title = untitled && row.projectName ? `${row.projectName} · ${workspaceName}` : workspaceName
  const branchBadge = untitled && !!row.branch && row.branch !== workspaceName
  const secondary = untitled
    ? (row.summary ??
      (!branchBadge && row.branch
        ? translate('auto.components.TaskPage.groups.onBranch', 'On branch {{branch}}', {
            branch: row.branch
          })
        : translate('auto.components.TaskPage.groups.noSummary', 'No task summary yet')))
    : null
  const workspaceById = new Map(workspaces.map((w) => [w.id, w]))
  const lastActive =
    row.lastActiveAt === null
      ? '—'
      : translate('auto.components.TaskPage.groups.active', 'Active {{age}}', {
          age: formatRowAge(row.lastActiveAt, now)
        })
  const lastActiveTitle =
    row.lastActiveAt === null
      ? undefined
      : translate('auto.components.TaskPage.groups.lastActiveTitle', 'Last active {{time}}', {
          time: new Date(row.lastActiveAt).toLocaleString()
        })
  return (
    <div
      data-task-row={row.group}
      className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 px-3 py-2.5 text-xs text-muted-foreground hover:bg-accent @4xl:grid-cols-[minmax(0,1fr)_30rem_8rem]"
    >
      <div className="col-start-1 row-start-1 flex min-w-0 flex-col">
        <div className="flex min-w-0 items-center gap-2">
          <button
            type="button"
            className="flex min-w-0 items-center gap-2 text-left text-[13px] font-medium text-foreground"
            onClick={tracker?.open ?? open}
            title={title}
          >
            <AgentStateDot state={row.dot} size="sm" title={null} />
            <span className="truncate">{title}</span>
            {branchBadge && (
              <span className="shrink-0 rounded bg-muted px-1 font-mono text-[10px] leading-4 text-muted-foreground">
                {row.branch}
              </span>
            )}
            {!row.linked && <Diamond className="size-3 shrink-0 text-muted-foreground" />}
          </button>
          {badge?.(row)}
        </div>
        {secondary && (
          <p className="truncate pl-5 text-[11px] text-muted-foreground/80" title={secondary}>
            {secondary}
          </p>
        )}
      </div>
      <div className="col-start-1 row-start-2 flex min-w-0 items-center gap-3 tabular-nums @4xl:col-start-2 @4xl:row-start-1">
        <span className="min-w-28 flex-1 truncate font-mono" title={row.source}>
          {row.linked
            ? row.source
            : translate('auto.components.TaskPage.groups.local', 'No tracker')}
        </span>
        <div className="w-12">
          {workspaces.length > 1 ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="xs"
                  aria-label={translate(
                    'auto.components.TaskPage.linearWorktreesColumn',
                    'Workspaces'
                  )}
                >
                  <Folders className="size-3.5" />
                  {workspaces.length}
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start">
                {workspaces.map((w) => (
                  <DropdownMenuItem key={w.id} onSelect={() => openWorkspace(w)}>
                    {w.displayName || w.branch || w.path}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          ) : (
            <span className="flex items-center gap-1" title={primary?.displayName}>
              <Folders className="size-3.5" />
              {workspaces.length}
            </span>
          )}
        </div>
        {row.agents.length > 0 ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="xs"
                aria-label={translate('auto.components.TaskPage.groups.agents', 'Agents')}
              >
                <Bot className="size-3.5" />
                <span>{row.agentCount}</span>
                {row.runningCount > 0 && (
                  <span className="flex items-center gap-0.5 text-[10px] font-medium">
                    <AgentStateDot state="working" size="sm" title={null} />
                    {row.runningCount}
                  </span>
                )}
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="w-80">
              {row.agents.map((agent) => {
                const workspace = workspaceById.get(agent.workspaceId)
                const name = agent.label ?? agentStateLabel(agent.dotState)
                return (
                  <DropdownMenuItem
                    key={
                      agent.id ??
                      [
                        agent.workspaceId,
                        agent.label ?? '',
                        agent.dotState,
                        agent.startedAt ?? '',
                        agent.finishedAt ?? '',
                        agent.stateChangedAt ?? '',
                        agent.task ?? ''
                      ].join('|')
                    }
                    className="items-start"
                    onSelect={() => {
                      if (workspace) {
                        openWorkspace(workspace)
                      }
                    }}
                  >
                    <AgentStateDot state={agent.dotState} size="sm" title={null} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate">
                        {name}
                        {agent.label && (
                          <span className="text-muted-foreground">
                            {' '}
                            · {agentStateLabel(agent.dotState)}
                          </span>
                        )}
                      </span>
                      {agent.task && (
                        <span className="block truncate text-muted-foreground">{agent.task}</span>
                      )}
                    </span>
                    {workspace && (
                      <span className="shrink-0 text-muted-foreground">
                        {workspace.displayName}
                      </span>
                    )}
                  </DropdownMenuItem>
                )
              })}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : (
          <span className="flex w-12 items-center gap-1">
            <Bot className="size-3.5" />
            {row.agentCount}
          </span>
        )}
        <span className="hidden w-[7.5rem] flex-col text-right @lg:flex" title={lastActiveTitle}>
          <span>{lastActive}</span>
          {row.activeMs !== null && (
            <span
              title={translate('auto.components.TaskPage.groups.runningTitle', 'Running for {{duration}}', {
                duration: formatCompactDuration(row.activeMs)
              })}
            >
              {translate('auto.components.TaskPage.groups.running', 'Running {{duration}}', {
                duration: formatCompactDuration(row.activeMs)
              })}
            </span>
          )}
        </span>
        <span className="hidden w-16 text-right @lg:block">
          {usd === null ? '—' : `$${usd.toFixed(2)}`}
        </span>
      </div>
      <div className="col-start-2 row-start-1 row-span-2 justify-self-end @4xl:col-start-3 @4xl:row-span-1">
        {action?.(row) ??
          (primary ? (
            <Button
              variant="outline"
              size="xs"
              onClick={open}
              title={
                workspaces.length > 1
                  ? translate(
                      'auto.components.TaskPage.groups.recent',
                      'Most recently active: {{name}}',
                      { name: primary.displayName }
                    )
                  : primary.displayName
              }
            >
              {openLabel}
            </Button>
          ) : (
            tracker && (
              <Button
                variant="outline"
                size="xs"
                onClick={tracker.context && !row.archived ? tracker.create : tracker.open}
              >
                {tracker.context && !row.archived
                  ? translate('auto.components.TaskPage.groups.create', 'Create workspace')
                  : details}
              </Button>
            )
          ))}
      </div>
    </div>
  )
}
