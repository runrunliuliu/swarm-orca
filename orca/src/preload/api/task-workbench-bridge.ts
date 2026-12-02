import { ipcRenderer } from 'electron'
import {
  TASK_WORKBENCH_RETROSPECTIVE_CHANNEL,
  type RetrospectiveQuery,
  type TaskWorkbenchRetrospectiveAnswer
} from '../../shared/task-workbench-retrospective-types'
import type { TaskWorkbenchApi } from './task-workbench-api'

export const taskWorkbenchApi: TaskWorkbenchApi = {
  retrospective: (query: RetrospectiveQuery): Promise<TaskWorkbenchRetrospectiveAnswer> =>
    ipcRenderer.invoke(TASK_WORKBENCH_RETROSPECTIVE_CHANNEL, query)
}
