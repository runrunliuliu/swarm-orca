import type { PRComment } from '../../shared/github/comment-types'
import type {
  GiteaConnectArgs,
  GiteaConnectResult,
  GiteaConnectionStatus
} from '../../shared/gitea-credentials'
import type {
  GiteaCommentMutationResult,
  GiteaMutationResult,
  GiteaPRMergeInput,
  GiteaPRUpdateInput,
  GiteaPullRequestDetail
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
}
