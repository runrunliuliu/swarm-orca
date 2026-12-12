import { useState, type ReactNode } from 'react'
import { Check, Diamond, ListFilter, X } from 'lucide-react'
import { AgentStateDot } from '@/components/AgentStateDot'
import { Button } from '@/components/ui/button'
import { translate } from '@/i18n/i18n'
import {
  taskListFilterCounts,
  taskListVisibleRows,
  type TaskListGroup
} from '@/lib/task-workbench/task-list-filters'
import type { TaskListRow } from '@/lib/task-workbench/task-list'
import type { Worktree } from '../../../../shared/worktree/types'
import { TaskRow } from './TaskRow'

type Slots = {
  banner?: ReactNode
  badge?: (row: TaskListRow) => ReactNode
  action?: (row: TaskListRow) => ReactNode
}
type Props = Slots & {
  rows: TaskListRow[]
  cost: (row: TaskListRow) => number | null
  openWorkspace: (w: Worktree) => void
  /** Render clock, shared with the projection so ages and durations agree. */
  now: number
}
const groups: TaskListGroup[] = ['needs-you', 'working', 'delivered']

// A raw button, not <Button>: the pressed treatment (primary tint) is a filter
// chip state no Button variant owns, and restyling the primitive is lint-banned.
const chipClass = (pressed: boolean): string =>
  [
    'inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-md border px-2 text-xs font-medium whitespace-nowrap transition-colors outline-none',
    'focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50',
    pressed
      ? 'border-primary/60 bg-primary/10 text-foreground'
      : 'border-border bg-background text-muted-foreground hover:border-muted-foreground/35 hover:bg-accent hover:text-accent-foreground'
  ].join(' ')

function ToggleButton({
  pressed,
  onClick,
  children
}: {
  pressed: boolean
  onClick: () => void
  children: ReactNode
}): React.JSX.Element {
  return (
    <button type="button" aria-pressed={pressed} className={chipClass(pressed)} onClick={onClick}>
      {children}
    </button>
  )
}

export function TaskGroups({
  rows,
  banner,
  now,
  cost,
  badge,
  action,
  openWorkspace
}: Props): React.JSX.Element {
  const [filter, setFilter] = useState<TaskListGroup | null>(null)
  const [local, setLocal] = useState(false)
  const [grouped, setGrouped] = useState(true)
  const [archived, setArchived] = useState(false)
  const labels: Record<TaskListGroup, string> = {
    'needs-you': translate('auto.components.TaskPage.rowActivity.needsYou', 'Needs you'),
    working: translate('auto.components.TaskPage.rowActivity.working', 'Working'),
    delivered: translate(
      'auto.components.TaskPage.rowActivity.deliveredDetail',
      'Delivered · agent done'
    )
  }
  const notes: Record<TaskListGroup, string> = {
    'needs-you': translate(
      'auto.components.TaskPage.groups.noteNeedsYou',
      'Agents are blocked, waiting for input, or failed — they need you.'
    ),
    working: translate(
      'auto.components.TaskPage.groups.noteWorking',
      'Agents are running a turn right now.'
    ),
    delivered: translate(
      'auto.components.TaskPage.groups.noteDelivered',
      'An agent finished its turn — review and merge are still up to you.'
    )
  }
  const filters = { group: filter, local, archived }
  const counts = taskListFilterCounts(rows, filters)
  const visible = taskListVisibleRows(rows, filters)
  const sections = grouped
    ? groups.map((group) => ({
        group,
        rows: visible.filter((row) => row.group === group)
      }))
    : [{ group: null, rows: visible }]
  const clearFilters = (): void => {
    setFilter(null)
    setLocal(false)
  }
  return (
    <div className="@container flex min-h-0 flex-1 flex-col">
      {banner}
      <div className="flex flex-wrap items-center gap-1.5 py-3">
        {groups.map((group) => {
          const pressed = filter === group
          return (
            <ToggleButton
              key={group}
              pressed={pressed}
              onClick={() => setFilter(pressed ? null : group)}
            >
              {pressed ? (
                <Check className="size-3" />
              ) : (
                <AgentStateDot
                  state={
                    group === 'needs-you' ? 'waiting' : group === 'working' ? 'working' : 'done'
                  }
                  size="sm"
                  title={null}
                />
              )}
              {labels[group]} {counts.groups[group]}
            </ToggleButton>
          )
        })}
        <ToggleButton pressed={local} onClick={() => setLocal(!local)}>
          {local ? <Check className="size-3" /> : <Diamond className="size-3" />}
          {translate('auto.components.TaskPage.groups.local', 'No tracker')} {counts.local}
        </ToggleButton>
        {(filter !== null || local) && (
          <Button variant="ghost" size="xs" onClick={clearFilters}>
            <X className="size-3" />
            {translate('auto.components.TaskPage.groups.clearFilters', 'Clear filters')}
          </Button>
        )}
        {(archived || rows.some((row) => row.archived)) && (
          <ToggleButton pressed={archived} onClick={() => setArchived(!archived)}>
            {translate('auto.components.TaskPage.groups.archived', 'Show archived')}
          </ToggleButton>
        )}
        <div className="ml-auto">
          <button
            type="button"
            aria-pressed={grouped}
            className={chipClass(grouped)}
            onClick={() => setGrouped(!grouped)}
          >
            <ListFilter className="size-3" />
            {translate('auto.components.TaskPage.groups.group', 'Group by status')}
          </button>
        </div>
      </div>
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto scrollbar-sleek">
        {!visible.length && (
          <div role="status" className="py-8 text-center text-sm text-muted-foreground">
            <p>{translate('auto.components.TaskPage.groups.empty', 'No matching tasks')}</p>
            {(filter !== null || local) && (
              <Button variant="ghost" size="xs" className="mt-2" onClick={clearFilters}>
                <X className="size-3" />
                {translate('auto.components.TaskPage.groups.clearFilters', 'Clear filters')}
              </Button>
            )}
          </div>
        )}
        {sections.map(
          ({ group, rows: items }) =>
            items.length > 0 && (
              <section key={group ?? 'flat'} data-task-group={group}>
                {group && (
                  <div className="mb-1.5">
                    <h3 className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                      {labels[group]} · {items.length}
                    </h3>
                    <p className="text-[11px] text-muted-foreground/80">{notes[group]}</p>
                  </div>
                )}
                <div className="divide-y divide-border/50 overflow-hidden rounded-lg border border-border/60">
                  {items.map((row) => (
                    <TaskRow
                      key={row.key}
                      row={row}
                      now={now}
                      cost={cost}
                      badge={badge}
                      action={action}
                      openWorkspace={openWorkspace}
                    />
                  ))}
                </div>
              </section>
            )
        )}
      </div>
    </div>
  )
}
