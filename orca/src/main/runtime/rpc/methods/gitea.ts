import { defineMethod } from '../core'
import { getGiteaAuthStatus } from '../../../gitea/client'
import {
  createGiteaIssue,
  getGiteaIssueDetails,
  listGiteaAssignableUsers,
  listGiteaIssues,
  listGiteaLabels,
  updateGiteaIssue
} from '../../../gitea/issues'
import {
  addGiteaPullRequestComment,
  getGiteaPullRequestDetails,
  listGiteaPullRequestComments
} from '../../../gitea/pull-request-comments'
import { mergeGiteaPullRequest, updateGiteaPullRequest } from '../../../gitea/pull-request-mutations'
import {
  addGiteaPullRequestInlineComment,
  listGiteaPullRequestReviewComments,
  resolveGiteaPullRequestReview
} from '../../../gitea/pull-request-reviews'
import { getGiteaActionJobLogDetails, listGiteaPullRequestChecks } from '../../../gitea/actions-checks'
import {
  GiteaAddCommentParams,
  GiteaAddInlineCommentParams,
  GiteaCreateIssueParams,
  GiteaEmptyParams,
  GiteaIssueDetailsParams,
  GiteaIssuesListParams,
  GiteaJobLogParams,
  GiteaMergePRParams,
  GiteaPRSelectorParams,
  GiteaRepoSelector,
  GiteaResolveReviewParams,
  GiteaUpdateIssueParams,
  GiteaUpdatePRParams
} from '../../../../shared/rpc-contract/gitea-params'

export const GITEA_METHODS = [
  defineMethod({
    name: 'gitea.authStatus',
    params: GiteaEmptyParams,
    handler: async () => getGiteaAuthStatus()
  }),
  defineMethod({
    name: 'gitea.listIssues',
    params: GiteaIssuesListParams,
    handler: async (params, { runtime }) => {
      const repo = await runtime.showRepo(params.repo)
      return listGiteaIssues(
        repo.path,
        {
          state: params.state,
          query: params.query,
          labels: params.labels,
          page: params.page,
          limit: params.limit
        },
        repo.connectionId ?? null
      )
    }
  }),
  defineMethod({
    name: 'gitea.issueDetails',
    params: GiteaIssueDetailsParams,
    handler: async (params, { runtime }) => {
      const repo = await runtime.showRepo(params.repo)
      return getGiteaIssueDetails(repo.path, params.issueNumber, repo.connectionId ?? null)
    }
  }),
  defineMethod({
    name: 'gitea.createIssue',
    params: GiteaCreateIssueParams,
    handler: async (params, { runtime }) => {
      const repo = await runtime.showRepo(params.repo)
      return createGiteaIssue(
        repo.path,
        {
          title: params.title,
          body: params.body,
          labels: params.labels,
          assignees: params.assignees
        },
        repo.connectionId ?? null
      )
    }
  }),
  defineMethod({
    name: 'gitea.updateIssue',
    params: GiteaUpdateIssueParams,
    handler: async (params, { runtime }) => {
      const repo = await runtime.showRepo(params.repo)
      return updateGiteaIssue(
        repo.path,
        params.issueNumber,
        params.updates,
        repo.connectionId ?? null
      )
    }
  }),
  defineMethod({
    name: 'gitea.addComment',
    params: GiteaAddCommentParams,
    handler: async (params, { runtime }) => {
      const repo = await runtime.showRepo(params.repo)
      return addGiteaPullRequestComment(
        repo.path,
        params.number,
        params.body,
        repo.connectionId ?? null
      )
    }
  }),
  defineMethod({
    name: 'gitea.listLabels',
    params: GiteaRepoSelector,
    handler: async (params, { runtime }) => {
      const repo = await runtime.showRepo(params.repo)
      return listGiteaLabels(repo.path, repo.connectionId ?? null)
    }
  }),
  defineMethod({
    name: 'gitea.listAssignableUsers',
    params: GiteaRepoSelector,
    handler: async (params, { runtime }) => {
      const repo = await runtime.showRepo(params.repo)
      return listGiteaAssignableUsers(repo.path, repo.connectionId ?? null)
    }
  }),
  defineMethod({
    name: 'gitea.prDetails',
    params: GiteaPRSelectorParams,
    handler: async (params, { runtime }) => {
      const repo = await runtime.showRepo(params.repo)
      return getGiteaPullRequestDetails(repo.path, params.prNumber, repo.connectionId ?? null)
    }
  }),
  defineMethod({
    name: 'gitea.prComments',
    params: GiteaPRSelectorParams,
    handler: async (params, { runtime }) => {
      const repo = await runtime.showRepo(params.repo)
      return listGiteaPullRequestComments(repo.path, params.prNumber, repo.connectionId ?? null)
    }
  }),
  defineMethod({
    name: 'gitea.prReviewComments',
    params: GiteaPRSelectorParams,
    handler: async (params, { runtime }) => {
      const repo = await runtime.showRepo(params.repo)
      return listGiteaPullRequestReviewComments(
        repo.path,
        params.prNumber,
        repo.connectionId ?? null
      )
    }
  }),
  defineMethod({
    name: 'gitea.addPRInlineComment',
    params: GiteaAddInlineCommentParams,
    handler: async (params, { runtime }) => {
      const repo = await runtime.showRepo(params.repo)
      return addGiteaPullRequestInlineComment(
        repo.path,
        params.prNumber,
        {
          path: params.path,
          line: params.line,
          body: params.body,
          commitId: params.commitId
        },
        repo.connectionId ?? null
      )
    }
  }),
  defineMethod({
    name: 'gitea.resolvePRReview',
    params: GiteaResolveReviewParams,
    handler: async (params, { runtime }) => {
      const repo = await runtime.showRepo(params.repo)
      return resolveGiteaPullRequestReview(
        repo.path,
        params.prNumber,
        {
          reviewId: params.reviewId,
          resolved: params.resolved,
          message: params.message
        },
        repo.connectionId ?? null
      )
    }
  }),
  defineMethod({
    name: 'gitea.updatePR',
    params: GiteaUpdatePRParams,
    handler: async (params, { runtime }) => {
      const repo = await runtime.showRepo(params.repo)
      return updateGiteaPullRequest(
        repo.path,
        params.prNumber,
        params.updates,
        repo.connectionId ?? null
      )
    }
  }),
  defineMethod({
    name: 'gitea.mergePR',
    params: GiteaMergePRParams,
    handler: async (params, { runtime }) => {
      const repo = await runtime.showRepo(params.repo)
      return mergeGiteaPullRequest(
        repo.path,
        params.prNumber,
        {
          method: params.method,
          deleteBranchAfterMerge: params.deleteBranchAfterMerge,
          title: params.title,
          message: params.message
        },
        repo.connectionId ?? null
      )
    }
  }),
  defineMethod({
    name: 'gitea.prChecks',
    params: GiteaPRSelectorParams,
    handler: async (params, { runtime }) => {
      const repo = await runtime.showRepo(params.repo)
      return listGiteaPullRequestChecks(
        repo.path,
        params.prNumber,
        params.headSha,
        repo.connectionId ?? null
      )
    }
  }),
  defineMethod({
    name: 'gitea.jobLogDetails',
    params: GiteaJobLogParams,
    handler: async (params, { runtime }) => {
      const repo = await runtime.showRepo(params.repo)
      return getGiteaActionJobLogDetails(
        repo.path,
        params.jobId,
        params.checkName,
        params.url,
        repo.connectionId ?? null
      )
    }
  })
]
