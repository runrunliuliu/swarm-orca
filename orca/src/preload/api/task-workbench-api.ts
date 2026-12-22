import type {
  RetrospectiveQuery,
  TaskWorkbenchRetrospectiveAnswer
} from '../../shared/task-workbench-retrospective-types'
import type { TaskWorkbenchCompletedIssuesAnswer } from '../../shared/task-workbench-completed-issues-types'

export type TaskWorkbenchApi = {
  /** Read-only and client-local: the archive root, when set, is this host's (§7.14.5). */
  retrospective: (query: RetrospectiveQuery) => Promise<TaskWorkbenchRetrospectiveAnswer>
  /** Read-only: completed-issue events from the same delivery archive index (issue #399). */
  completedIssues: () => Promise<TaskWorkbenchCompletedIssuesAnswer>
}
