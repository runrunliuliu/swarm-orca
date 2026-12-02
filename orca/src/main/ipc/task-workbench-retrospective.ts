/**
 * `taskWorkbench:retrospective` — the only edge between the renderer and the retrospective archive
 * (README §7.14.2). Read-only: it reads the index and the reports it points at, and writes nothing
 * into profile-state, `taskRecords` or the archive itself (a `mismatch` stays a mismatch).
 */

import { ipcMain } from 'electron'
import { isRecord } from '../../shared/unknown-record'
import {
  TASK_WORKBENCH_RETROSPECTIVE_CHANNEL,
  type RetrospectiveQuery,
  type TaskWorkbenchRetrospectiveAnswer
} from '../../shared/task-workbench-retrospective-types'
import {
  disabledRetrospectiveAnswer,
  invalidRetrospectiveAnswer,
  readRetrospectiveArchive,
  resolveRetrospectiveArchiveRoot
} from '../task-workbench/retrospective-archive'

export function isRetrospectiveQuery(value: unknown): value is RetrospectiveQuery {
  if (!isRecord(value)) {
    return false
  }
  const issue = value.issue
  const worktree = value.worktree
  if (issue !== undefined && !(typeof issue === 'number' && Number.isInteger(issue) && issue > 0)) {
    return false
  }
  if (worktree !== undefined && !(typeof worktree === 'string' && worktree.trim().length > 0)) {
    return false
  }
  return issue !== undefined || worktree !== undefined
}

export function registerTaskWorkbenchRetrospectiveHandlers(options?: {
  resolveArchiveRoot?: () => string | null
}): void {
  const resolveRoot = options?.resolveArchiveRoot ?? (() => resolveRetrospectiveArchiveRoot())
  ipcMain.removeHandler(TASK_WORKBENCH_RETROSPECTIVE_CHANNEL)
  // Why not throw: the panel renders the state it is given. A rejected invoke would replace
  // "unverified, with a reason" with an error the reader cannot act on.
  ipcMain.handle(
    TASK_WORKBENCH_RETROSPECTIVE_CHANNEL,
    (_event, query: unknown): TaskWorkbenchRetrospectiveAnswer => {
      if (!isRetrospectiveQuery(query)) {
        return invalidRetrospectiveAnswer()
      }
      const archiveRoot = resolveRoot()
      if (archiveRoot === null) {
        return disabledRetrospectiveAnswer()
      }
      try {
        return readRetrospectiveArchive(archiveRoot, query)
      } catch (error) {
        const reason = error instanceof Error && error.message ? error.message : 'unknown error'
        return {
          state: 'unverified',
          answer: `unverified (read_failed: ${reason})`,
          reports: [],
          unverified: [],
          none: [],
          skipped: [],
          tailIncomplete: false
        }
      }
    }
  )
}
