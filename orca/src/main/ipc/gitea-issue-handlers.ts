import { ipcMain } from 'electron'
import type {
  GiteaCreateIssueInput,
  GiteaIssueListQuery,
  GiteaUpdateIssueInput
} from '../../shared/gitea-types'
import type { Store } from '../persistence'
import {
  createGiteaIssue,
  getGiteaIssueDetails,
  listGiteaAssignableUsers,
  listGiteaIssues,
  listGiteaLabels,
  updateGiteaIssue
} from '../gitea/issues'
import { addGiteaPullRequestComment } from '../gitea/pull-request-comments'
import {
  assertRegisteredGiteaRepo,
  repoExecutionOptions,
  type GiteaRepoSelectorArgs
} from './gitea-pull-request-handlers'

export function registerGiteaIssueHandlers(store: Store): void {
  ipcMain.handle(
    'gitea:listIssues',
    async (_event, args: GiteaRepoSelectorArgs & GiteaIssueListQuery) => {
      const repo = assertRegisteredGiteaRepo(args, store)
      return listGiteaIssues(
        repo.path,
        {
          state: args.state,
          query: args.query,
          labels: args.labels,
          page: args.page,
          limit: args.limit
        },
        repo.connectionId ?? null,
        repoExecutionOptions(store, repo)
      )
    }
  )

  ipcMain.handle(
    'gitea:issueDetails',
    async (_event, args: GiteaRepoSelectorArgs & { issueNumber: number }) => {
      const repo = assertRegisteredGiteaRepo(args, store)
      return getGiteaIssueDetails(
        repo.path,
        args.issueNumber,
        repo.connectionId ?? null,
        repoExecutionOptions(store, repo)
      )
    }
  )

  ipcMain.handle(
    'gitea:createIssue',
    async (_event, args: GiteaRepoSelectorArgs & GiteaCreateIssueInput) => {
      const repo = assertRegisteredGiteaRepo(args, store)
      return createGiteaIssue(
        repo.path,
        {
          title: args.title,
          body: args.body,
          labels: args.labels,
          assignees: args.assignees
        },
        repo.connectionId ?? null,
        repoExecutionOptions(store, repo)
      )
    }
  )

  ipcMain.handle(
    'gitea:updateIssue',
    async (
      _event,
      args: GiteaRepoSelectorArgs & { issueNumber: number; updates: GiteaUpdateIssueInput }
    ) => {
      const repo = assertRegisteredGiteaRepo(args, store)
      return updateGiteaIssue(
        repo.path,
        args.issueNumber,
        args.updates,
        repo.connectionId ?? null,
        repoExecutionOptions(store, repo)
      )
    }
  )

  ipcMain.handle(
    'gitea:addIssueComment',
    async (_event, args: GiteaRepoSelectorArgs & { issueNumber: number; body: string }) => {
      const repo = assertRegisteredGiteaRepo(args, store)
      return addGiteaPullRequestComment(
        repo.path,
        args.issueNumber,
        args.body,
        repo.connectionId ?? null,
        repoExecutionOptions(store, repo)
      )
    }
  )

  ipcMain.handle('gitea:listLabels', async (_event, args: GiteaRepoSelectorArgs) => {
    const repo = assertRegisteredGiteaRepo(args, store)
    return listGiteaLabels(repo.path, repo.connectionId ?? null, repoExecutionOptions(store, repo))
  })

  ipcMain.handle('gitea:listAssignableUsers', async (_event, args: GiteaRepoSelectorArgs) => {
    const repo = assertRegisteredGiteaRepo(args, store)
    return listGiteaAssignableUsers(
      repo.path,
      repo.connectionId ?? null,
      repoExecutionOptions(store, repo)
    )
  })
}
