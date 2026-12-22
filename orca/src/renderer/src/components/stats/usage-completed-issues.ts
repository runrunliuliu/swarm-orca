import type { TaskWorkbenchCompletedIssuesAnswer } from '../../../../shared/task-workbench-completed-issues-types'
import { formatLocalDay } from './usage-overview-daily-series'

/**
 * The daily-completed-issues axis of the overview chart (issue #399). The series is host-level —
 * delivery archive rows are not provider sessions, so the scope toggle does not filter it; the
 * day window is the same local-day grouping the token series uses.
 *
 * Dedup rule: within one local day an issue counts once no matter how many archive rows it has;
 * an issue reopened and delivered again on a later day counts again on that day.
 */
export type CompletedIssuesView =
  | { status: 'loading' }
  | { status: 'unavailable' }
  | { status: 'ok'; countByDay: ReadonlyMap<string, number> }

export function completedIssuesView(
  answer: TaskWorkbenchCompletedIssuesAnswer | null
): CompletedIssuesView {
  if (answer === null) {
    return { status: 'loading' }
  }
  if (answer.state !== 'ok') {
    return { status: 'unavailable' }
  }
  // day -> issues seen that day; a Set per day is the (day, issue) dedup.
  const byDay = new Map<string, Set<number>>()
  for (const event of answer.events) {
    const at = new Date(event.completedAt)
    if (Number.isNaN(at.getTime())) {
      continue
    }
    const day = formatLocalDay(at)
    const issues = byDay.get(day) ?? new Set<number>()
    issues.add(event.issue)
    byDay.set(day, issues)
  }
  return {
    status: 'ok',
    countByDay: new Map([...byDay].map(([day, issues]) => [day, issues.size]))
  }
}

export function completedIssueCountOf(view: CompletedIssuesView, day: string): number | null {
  return view.status === 'ok' ? (view.countByDay.get(day) ?? 0) : null
}
