/**
 * `taskWorkbench:completedIssues` — read-only feed of completed-issue events for the Token
 * Stats overview's daily-completed-issues axis (issue #399). Same archive root as the
 * retrospective channel (`ORCA_RETROSPECTIVE_ARCHIVE_ROOT`); nothing is written.
 */

import { ipcMain } from 'electron'
import { TASK_WORKBENCH_COMPLETED_ISSUES_CHANNEL } from '../../shared/task-workbench-completed-issues-types'
import { readCompletedIssueEvents } from '../task-workbench/completed-issues-index'
import { resolveDeliveryArchiveRoot } from '../task-workbench/delivery-archive-root'

export function registerTaskWorkbenchCompletedIssuesHandlers(options?: {
  resolveArchiveRoot?: () => string | null
}): void {
  const resolveRoot = options?.resolveArchiveRoot ?? (() => resolveDeliveryArchiveRoot())
  ipcMain.removeHandler(TASK_WORKBENCH_COMPLETED_ISSUES_CHANNEL)
  // Why not throw: the chart renders the state it is given; a rejected invoke would replace
  // "unavailable" with an error the reader cannot act on.
  ipcMain.handle(TASK_WORKBENCH_COMPLETED_ISSUES_CHANNEL, () => {
    const archiveRoot = resolveRoot()
    if (archiveRoot === null) {
      return { state: 'unavailable', reason: 'no_archive_root' } as const
    }
    const read = readCompletedIssueEvents(archiveRoot)
    if (read.status === 'unreadable') {
      return { state: 'unavailable', reason: 'index_unreadable' } as const
    }
    return {
      state: 'ok',
      events: read.status === 'ok' ? read.events : [],
      tailIncomplete: read.status === 'ok' ? read.tailIncomplete : false
    } as const
  })
}
