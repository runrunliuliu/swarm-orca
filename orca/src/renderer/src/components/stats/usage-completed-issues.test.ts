import { describe, expect, it } from 'vitest'
import type { TaskWorkbenchCompletedIssuesAnswer } from '../../../../shared/task-workbench-completed-issues-types'
import { formatLocalDay } from './usage-overview-daily-series'
import { completedIssueCountOf, completedIssuesView } from './usage-completed-issues'

function okAnswer(
  events: { issue: number; completedAt: string }[]
): TaskWorkbenchCompletedIssuesAnswer {
  return { state: 'ok', events, tailIncomplete: false }
}

describe('completedIssuesView', () => {
  it('is loading until the answer arrives and unavailable when the source is', () => {
    expect(completedIssuesView(null).status).toBe('loading')
    expect(completedIssuesView({ state: 'unavailable', reason: 'no_archive_root' }).status).toBe(
      'unavailable'
    )
  })

  it('groups by local day and counts each issue once per day', () => {
    // Same instant twice for issue 1 (dedup), issue 2 alongside, and issue 1 again
    // exactly 24h later (a re-completion on the next local day, whatever the TZ).
    const events = [
      { issue: 1, completedAt: '2026-01-10T12:00:00.000Z' },
      { issue: 1, completedAt: '2026-01-10T12:00:00.000Z' },
      { issue: 2, completedAt: '2026-01-10T12:00:00.000Z' },
      { issue: 1, completedAt: '2026-01-11T12:00:00.000Z' }
    ]
    const view = completedIssuesView(okAnswer(events))
    expect(view.status).toBe('ok')
    if (view.status !== 'ok') {
      return
    }
    const dayA = formatLocalDay(new Date(events[0].completedAt))
    const dayB = formatLocalDay(new Date(events[3].completedAt))
    expect(dayB > dayA).toBe(true)
    expect(view.countByDay.get(dayA)).toBe(2)
    expect(view.countByDay.get(dayB)).toBe(1)
    expect(view.countByDay.size).toBe(2)
  })

  it('reports zero for a confirmed day with no completions and null when unavailable', () => {
    const day = formatLocalDay(new Date('2026-01-10T12:00:00.000Z'))
    const view = completedIssuesView(
      okAnswer([{ issue: 7, completedAt: '2026-01-10T12:00:00.000Z' }])
    )
    expect(completedIssueCountOf(view, day)).toBe(1)
    expect(completedIssueCountOf(view, '1999-01-01')).toBe(0)
    expect(completedIssueCountOf({ status: 'unavailable' }, day)).toBeNull()
  })
})
