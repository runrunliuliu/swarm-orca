import { useState, type ReactNode } from 'react'
import { Bot, Diamond, Folders, ListFilter } from 'lucide-react'
import { AgentStateDot } from '@/components/AgentStateDot'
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

type Slots = {
  banner?: ReactNode
  badge?: (row: TaskListRow) => ReactNode
  action?: (row: TaskListRow) => ReactNode
}
type Props = Slots & {
  rows: TaskListRow[]
  cost: (row: TaskListRow) => number | null
  openWorkspace: (w: Worktree) => void
}
const groups = ['needs-you', 'working', 'delivered'] as const

export function TaskGroups({ rows, banner, ...props }: Props): React.JSX.Element {
  const [filter, setFilter] = useState<TaskListRow['group'] | null>(null)
  const [local, setLocal] = useState(false)
  const [grouped, setGrouped] = useState(true)
  const [archived, setArchived] = useState(false)
  const labels = {
    'needs-you': translate('auto.components.TaskPage.rowActivity.needsYou', 'Needs you'),
    working: translate('auto.components.TaskPage.rowActivity.working', 'Working'),
    delivered: translate(
      'auto.components.TaskPage.rowActivity.deliveredDetail',
      'Delivered · agent done'
    )
  }
  const active = rows.filter((row) => archived || !row.archived)
  const visible = active.filter(
    (row) => (!local || !row.linked) && (!filter || row.group === filter)
  )
  const sections = grouped
    ? groups.map((group) => ({
        group,
        rows: visible.filter((row) => row.group === group)
      }))
    : [{ group: null, rows: visible }]
  return (
    <div className="@container flex min-h-0 flex-1 flex-col">
      {banner}
      <div className="flex flex-wrap items-center gap-1.5 py-3">
        {groups.map((group) => (
          <Button
            key={group}
            variant={filter === group ? 'secondary' : 'outline'}
            size="xs"
            aria-pressed={filter === group}
            onClick={() => setFilter(filter === group ? null : group)}
          >
            <AgentStateDot
              state={group === 'needs-you' ? 'waiting' : group === 'working' ? 'working' : 'done'}
              size="sm"
              title={null}
            />
            {labels[group]} {active.filter((row) => row.group === group).length}
          </Button>
        ))}
        <Button
          variant={local ? 'secondary' : 'outline'}
          size="xs"
          aria-pressed={local}
          onClick={() => setLocal(!local)}
        >
          <Diamond className="size-3" />
          {translate('auto.components.TaskPage.groups.local', 'No tracker')}{' '}
          {active.filter((row) => !row.linked).length}
        </Button>
        {rows.some((row) => row.archived) && (
          <Button
            variant={archived ? 'secondary' : 'ghost'}
            size="xs"
            aria-pressed={archived}
            onClick={() => setArchived(!archived)}
          >
            {translate('auto.components.TaskPage.groups.archived', 'Show archived')}
          </Button>
        )}
        <div className="ml-auto">
          <Button
            variant="outline"
            size="xs"
            aria-pressed={grouped}
            onClick={() => setGrouped(!grouped)}
          >
            <ListFilter className="size-3" />
            {translate('auto.components.TaskPage.groups.group', 'Group by status')}
          </Button>
        </div>
      </div>
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto scrollbar-sleek">
        {!visible.length && (
          <p role="status" className="py-8 text-center text-sm text-muted-foreground">
            {translate('auto.components.TaskPage.groups.empty', 'No matching tasks')}
          </p>
        )}
        {sections.map(
          ({ group, rows: items }) =>
            items.length > 0 && (
              <section key={group ?? 'flat'} data-task-group={group}>
                {group && (
                  <h3 className="mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                    {labels[group]} · {items.length}
                  </h3>
                )}
                <div className="divide-y divide-border/50 overflow-hidden rounded-lg border border-border/60">
                  {items.map((row) => (
                    <TaskRow key={row.key} row={row} {...props} />
                  ))}
                </div>
              </section>
            )
        )}
      </div>
    </div>
  )
}

function TaskRow({
  row,
  cost,
  badge,
  action,
  openWorkspace
}: Omit<Props, 'rows'> & { row: TaskListRow }): React.JSX.Element {
  const { tracker, workspaces } = row
  const primary = workspaces[0]
  const open = () => openWorkspace(primary)
  const usd = cost(row)
  const details = translate('auto.components.TaskPage.groups.details', 'View details')
  const openLabel = translate('auto.components.TaskPage.groups.open', 'Open workspace')
  return (
    <div
      data-task-row={row.group}
      className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 px-3 py-2.5 text-xs text-muted-foreground hover:bg-accent @4xl:grid-cols-[minmax(0,1fr)_24rem_8rem]"
    >
      <button
        type="button"
        className="flex min-w-0 items-center gap-2 text-left text-[13px] font-medium text-foreground"
        onClick={tracker?.open ?? open}
        title={row.title}
      >
        <AgentStateDot state={row.dot} size="sm" title={null} />
        <span className="truncate">{row.title}</span>
        {!row.linked && <Diamond className="size-3 shrink-0 text-muted-foreground" />}
        {badge?.(row)}
      </button>
      <div className="col-start-1 row-start-2 flex min-w-0 items-center gap-3 tabular-nums @4xl:col-start-2 @4xl:row-start-1">
        <span className="min-w-0 flex-1 truncate font-mono" title={row.source}>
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
        <span className="flex w-12 items-center gap-1">
          <Bot className="size-3.5" />
          {row.agentCount}
        </span>
        <span className="hidden w-12 text-right @lg:block">
          {row.elapsed === null ? '—' : formatCompactDuration(row.elapsed)}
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
