import type { PRCheckDetail, PRCheckRunDetails } from '../../shared/github/check-types'
import type { PRComment } from '../../shared/github/comment-types'
import type {
  GiteaConnectArgs,
  GiteaConnectResult,
  GiteaConnectionStatus
} from '../../shared/gitea-credentials'
import type {
  GiteaAssignableUser,
  GiteaCommentMutationResult,
  GiteaCreateIssueInput,
  GiteaIssueCreateResult,
  GiteaIssueDetail,
  GiteaIssueListQuery,
  GiteaIssueListResult,
  GiteaLabel,
  GiteaMutationResult,
  GiteaPRInlineCommentInput,
  GiteaPRMergeInput,
  GiteaPRUpdateInput,
  GiteaPullRequestDetail,
  GiteaReviewResolveInput,
  GiteaUpdateIssueInput
} from '../../shared/gitea-types'

export type GiteaRepoSelectorArgs = {
  repoPath: string
  repoId?: string | null
  repoOwnerExecutionHostId?: string
}

export type GiteaApi = {
  connect: (args: GiteaConnectArgs) => Promise<GiteaConnectResult>
  disconnect: () => Promise<void>
  status: () => Promise<GiteaConnectionStatus>
  prDetails: (
    args: GiteaRepoSelectorArgs & { prNumber: number }
  ) => Promise<GiteaPullRequestDetail | null>
  prComments: (args: GiteaRepoSelectorArgs & { prNumber: number }) => Promise<PRComment[]>
  addPRComment: (
    args: GiteaRepoSelectorArgs & { prNumber: number; body: string }
  ) => Promise<GiteaCommentMutationResult>
  updatePRComment: (
    args: GiteaRepoSelectorArgs & { commentId: number; body: string }
  ) => Promise<GiteaCommentMutationResult>
  deletePRComment: (
    args: GiteaRepoSelectorArgs & { commentId: number }
  ) => Promise<GiteaMutationResult>
  updatePR: (
    args: GiteaRepoSelectorArgs & { prNumber: number; updates: GiteaPRUpdateInput }
  ) => Promise<GiteaMutationResult>
  closePR: (args: GiteaRepoSelectorArgs & { prNumber: number }) => Promise<GiteaMutationResult>
  reopenPR: (args: GiteaRepoSelectorArgs & { prNumber: number }) => Promise<GiteaMutationResult>
  mergePR: (
    args: GiteaRepoSelectorArgs & { prNumber: number } & GiteaPRMergeInput
  ) => Promise<GiteaMutationResult>
  listIssues: (
    args: GiteaRepoSelectorArgs & GiteaIssueListQuery
  ) => Promise<GiteaIssueListResult>
  issueDetails: (
    args: GiteaRepoSelectorArgs & { issueNumber: number }
  ) => Promise<GiteaIssueDetail | null>
  createIssue: (
    args: GiteaRepoSelectorArgs & GiteaCreateIssueInput
  ) => Promise<GiteaIssueCreateResult>
  updateIssue: (
    args: GiteaRepoSelectorArgs & { issueNumber: number; updates: GiteaUpdateIssueInput }
  ) => Promise<GiteaMutationResult>
  addIssueComment: (
    args: GiteaRepoSelectorArgs & { issueNumber: number; body: string }
  ) => Promise<GiteaCommentMutationResult>
  listLabels: (args: GiteaRepoSelectorArgs) => Promise<GiteaLabel[]>
  listAssignableUsers: (args: GiteaRepoSelectorArgs) => Promise<GiteaAssignableUser[]>
  prReviewComments: (args: GiteaRepoSelectorArgs & { prNumber: number }) => Promise<PRComment[]>
  addPRInlineComment: (
    args: GiteaRepoSelectorArgs & { prNumber: number; input: GiteaPRInlineCommentInput }
  ) => Promise<GiteaCommentMutationResult>
  resolvePRReview: (
    args: GiteaRepoSelectorArgs & { prNumber: number; input: GiteaReviewResolveInput }
  ) => Promise<GiteaMutationResult>
  prChecks: (
    args: GiteaRepoSelectorArgs & { prNumber: number; headSha?: string | null }
  ) => Promise<PRCheckDetail[]>
  jobLogDetails: (
    args: GiteaRepoSelectorArgs & { jobId: number; checkName?: string; url?: string | null }
  ) => Promise<PRCheckRunDetails | null>
}
