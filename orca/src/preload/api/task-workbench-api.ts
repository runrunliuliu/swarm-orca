import type {
  RetrospectiveQuery,
  TaskWorkbenchRetrospectiveAnswer
} from '../../shared/task-workbench-retrospective-types'

export type TaskWorkbenchApi = {
  /** Read-only and client-local: the archive root, when set, is this host's (§7.14.5). */
  retrospective: (query: RetrospectiveQuery) => Promise<TaskWorkbenchRetrospectiveAnswer>
}
