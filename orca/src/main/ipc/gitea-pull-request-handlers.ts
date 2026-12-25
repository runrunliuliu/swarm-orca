import { resolve } from 'node:path'
import { ipcMain } from 'electron'
import type { Repo } from '../../shared/repo-types'
import { getRepoExecutionHostId } from '../../shared/execution-host'
import type {
  GiteaPRInlineCommentInput,
  GiteaPRMergeInput,
  GiteaPRUpdateInput,
  GiteaReviewResolveInput
} from '../../shared/gitea-types'
import type { Store } from '../persistence'
import { getLocalProjectWorktreeGitOptions } from '../project-runtime-git-options'
import type { HostedReviewExecutionOptions } from '../source-control/hosted-review-git-options'
import {
  addGiteaPullRequestComment,
  deleteGiteaPullRequestComment,
  getGiteaPullRequestDetails,
  listGiteaPullRequestComments,
  updateGiteaPullRequestComment
} from '../gitea/pull-request-comments'
import {
  closeGiteaPullRequest,
  mergeGiteaPullRequest,
  reopenGiteaPullRequest,
  updateGiteaPullRequest
} from '../gitea/pull-request-mutations'
import {
  addGiteaPullRequestInlineComment,
  listGiteaPullRequestReviewComments,
  resolveGiteaPullRequestReview
} from '../gitea/pull-request-reviews'
import { getGiteaActionJobLogDetails, listGiteaPullRequestChecks } from '../gitea/actions-checks'

export type GiteaRepoSelectorArgs = {
  repoPath: string
  repoId?: string | null
  repoOwnerExecutionHostId?: string
}

export function assertRegisteredGiteaRepo(args: GiteaRepoSelectorArgs, store: Store): Repo {
  const repoId = args.repoId?.trim() || null
  if (args.repoOwnerExecutionHostId) {
    const resolvedRepoPath = resolve(args.repoPath)
    const matches = store
      .getRepos()
      .filter(
        (repo) =>
          (!repoId || repo.id === repoId) &&
          resolve(repo.path) === resolvedRepoPath &&
          getRepoExecutionHostId(repo) === args.repoOwnerExecutionHostId
      )
    if (matches.length === 1) {
      return matches[0]
    }
    throw new Error('Access denied: unknown repository path')
  }
  if (repoId) {
    const repo = store.getRepo(repoId)
    if (repo) {
      return repo
    }
  }
  const resolvedRepoPath = resolve(args.repoPath)
  const repo = store.getRepos().find((r) => resolve(r.path) === resolvedRepoPath)
  if (!repo) {
    throw new Error('Access denied: unknown repository path')
  }
  return repo
}

export function repoExecutionOptions(store: Store, repo: Repo): HostedReviewExecutionOptions {
  const localGitOptions = getLocalProjectWorktreeGitOptions(store, repo)
  return localGitOptions.wslDistro
    ? { localGitExecOptions: { wslDistro: localGitOptions.wslDistro } }
    : {}
}

export function registerGiteaPullRequestHandlers(store: Store): void {
  ipcMain.handle('gitea:prDetails', async (_event, args: GiteaRepoSelectorArgs & { prNumber: number }) => {
    const repo = assertRegisteredGiteaRepo(args, store)
    return getGiteaPullRequestDetails(
      repo.path,
      args.prNumber,
      repo.connectionId ?? null,
      repoExecutionOptions(store, repo)
    )
  })

  ipcMain.handle(
    'gitea:prComments',
    async (_event, args: GiteaRepoSelectorArgs & { prNumber: number }) => {
      const repo = assertRegisteredGiteaRepo(args, store)
      return listGiteaPullRequestComments(
        repo.path,
        args.prNumber,
        repo.connectionId ?? null,
        repoExecutionOptions(store, repo)
      )
    }
  )

  ipcMain.handle(
    'gitea:addPRComment',
    async (_event, args: GiteaRepoSelectorArgs & { prNumber: number; body: string }) => {
      const repo = assertRegisteredGiteaRepo(args, store)
      return addGiteaPullRequestComment(
        repo.path,
        args.prNumber,
        args.body,
        repo.connectionId ?? null,
        repoExecutionOptions(store, repo)
      )
    }
  )

  ipcMain.handle(
    'gitea:updatePRComment',
    async (_event, args: GiteaRepoSelectorArgs & { commentId: number; body: string }) => {
      const repo = assertRegisteredGiteaRepo(args, store)
      return updateGiteaPullRequestComment(
        repo.path,
        args.commentId,
        args.body,
        repo.connectionId ?? null,
        repoExecutionOptions(store, repo)
      )
    }
  )

  ipcMain.handle(
    'gitea:deletePRComment',
    async (_event, args: GiteaRepoSelectorArgs & { commentId: number }) => {
      const repo = assertRegisteredGiteaRepo(args, store)
      return deleteGiteaPullRequestComment(
        repo.path,
        args.commentId,
        repo.connectionId ?? null,
        repoExecutionOptions(store, repo)
      )
    }
  )

  ipcMain.handle(
    'gitea:updatePR',
    async (
      _event,
      args: GiteaRepoSelectorArgs & { prNumber: number; updates: GiteaPRUpdateInput }
    ) => {
      const repo = assertRegisteredGiteaRepo(args, store)
      return updateGiteaPullRequest(
        repo.path,
        args.prNumber,
        args.updates,
        repo.connectionId ?? null,
        repoExecutionOptions(store, repo)
      )
    }
  )

  ipcMain.handle(
    'gitea:closePR',
    async (_event, args: GiteaRepoSelectorArgs & { prNumber: number }) => {
      const repo = assertRegisteredGiteaRepo(args, store)
      return closeGiteaPullRequest(
        repo.path,
        args.prNumber,
        repo.connectionId ?? null,
        repoExecutionOptions(store, repo)
      )
    }
  )

  ipcMain.handle(
    'gitea:reopenPR',
    async (_event, args: GiteaRepoSelectorArgs & { prNumber: number }) => {
      const repo = assertRegisteredGiteaRepo(args, store)
      return reopenGiteaPullRequest(
        repo.path,
        args.prNumber,
        repo.connectionId ?? null,
        repoExecutionOptions(store, repo)
      )
    }
  )

  ipcMain.handle(
    'gitea:mergePR',
    async (_event, args: GiteaRepoSelectorArgs & { prNumber: number } & GiteaPRMergeInput) => {
      const repo = assertRegisteredGiteaRepo(args, store)
      return mergeGiteaPullRequest(
        repo.path,
        args.prNumber,
        {
          method: args.method,
          deleteBranchAfterMerge: args.deleteBranchAfterMerge,
          title: args.title,
          message: args.message
        },
        repo.connectionId ?? null,
        repoExecutionOptions(store, repo)
      )
    }
  )

  ipcMain.handle(
    'gitea:prReviewComments',
    async (_event, args: GiteaRepoSelectorArgs & { prNumber: number }) => {
      const repo = assertRegisteredGiteaRepo(args, store)
      return listGiteaPullRequestReviewComments(
        repo.path,
        args.prNumber,
        repo.connectionId ?? null,
        repoExecutionOptions(store, repo)
      )
    }
  )

  ipcMain.handle(
    'gitea:addPRInlineComment',
    async (
      _event,
      args: GiteaRepoSelectorArgs & { prNumber: number; input: GiteaPRInlineCommentInput }
    ) => {
      const repo = assertRegisteredGiteaRepo(args, store)
      return addGiteaPullRequestInlineComment(
        repo.path,
        args.prNumber,
        args.input,
        repo.connectionId ?? null,
        repoExecutionOptions(store, repo)
      )
    }
  )

  ipcMain.handle(
    'gitea:resolvePRReview',
    async (
      _event,
      args: GiteaRepoSelectorArgs & { prNumber: number; input: GiteaReviewResolveInput }
    ) => {
      const repo = assertRegisteredGiteaRepo(args, store)
      return resolveGiteaPullRequestReview(
        repo.path,
        args.prNumber,
        args.input,
        repo.connectionId ?? null,
        repoExecutionOptions(store, repo)
      )
    }
  )

  ipcMain.handle(
    'gitea:prChecks',
    async (_event, args: GiteaRepoSelectorArgs & { prNumber: number; headSha?: string | null }) => {
      const repo = assertRegisteredGiteaRepo(args, store)
      return listGiteaPullRequestChecks(
        repo.path,
        args.prNumber,
        args.headSha,
        repo.connectionId ?? null,
        repoExecutionOptions(store, repo)
      )
    }
  )

  ipcMain.handle(
    'gitea:jobLogDetails',
    async (
      _event,
      args: GiteaRepoSelectorArgs & { jobId: number; checkName?: string; url?: string | null }
    ) => {
      const repo = assertRegisteredGiteaRepo(args, store)
      return getGiteaActionJobLogDetails(
        repo.path,
        args.jobId,
        args.checkName,
        args.url,
        repo.connectionId ?? null,
        repoExecutionOptions(store, repo)
      )
    }
  )
}
