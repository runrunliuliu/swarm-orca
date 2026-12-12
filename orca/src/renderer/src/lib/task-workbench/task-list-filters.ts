import type { TaskListRow } from './task-list'

export type TaskListGroup = TaskListRow['group']

/** The three orthogonal filters the task list offers. `group` is the status
 *  group, `local` the no-tracker attribute, `archived` the archived view —
 *  they intersect rather than replace each other. */
export type TaskListFilters = {
  group: TaskListGroup | null
  local: boolean
  archived: boolean
}

/** Rows surviving every active filter, in projection order. */
export function taskListVisibleRows(
  rows: readonly TaskListRow[],
  filters: TaskListFilters
): TaskListRow[] {
  return rows.filter(
    (row) =>
      (filters.archived || !row.archived) &&
      (!filters.local || !row.linked) &&
      (!filters.group || row.group === filters.group)
  )
}

/** Per-button counts for the filter bar. Each count respects the *other*
 *  active filters but ignores its own dimension, so selecting "No tracker"
 *  recomputes the status counts inside that scope (and vice versa) instead of
 *  leaving a stale total that looks like rows were lost. */
export function taskListFilterCounts(
  rows: readonly TaskListRow[],
  filters: TaskListFilters
): { groups: Record<TaskListGroup, number>; local: number } {
  const base = rows.filter((row) => filters.archived || !row.archived)
  const groups: Record<TaskListGroup, number> = {
    'needs-you': 0,
    working: 0,
    delivered: 0
  }
  for (const row of base) {
    if (!filters.local || !row.linked) {
      groups[row.group] += 1
    }
  }
  const local = base.filter(
    (row) => !row.linked && (!filters.group || row.group === filters.group)
  ).length
  return { groups, local }
}
