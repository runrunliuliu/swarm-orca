import type { PRComment } from './github/comment-types'
import type { CheckStatus, PRMergeableState } from './github/pull-request-types'

export type GiteaPRMergeMethod = 'merge' | 'squash' | 'rebase'

export type GiteaPullRequestDetail = {
  number: number
  title: string
  body: string
  state: 'open' | 'closed' | 'merged' | 'draft'
  url: string
  status: CheckStatus
  updatedAt: string
  mergeable: PRMergeableState
  headSha?: string
  headRef: string
  baseRef: string
  author: string
  draft: boolean
  comments: PRComment[]
}

export type GiteaPRUpdateInput = {
  title?: string
  body?: string
  base?: string
  state?: 'open' | 'closed'
  readyForReview?: boolean
}

export type GiteaPRMergeInput = {
  method?: GiteaPRMergeMethod
  deleteBranchAfterMerge?: boolean
  title?: string
  message?: string
}

export type GiteaMutationResult = { ok: true } | { ok: false; error: string }

export type GiteaCommentMutationResult =
  | { ok: true; comment: PRComment }
  | { ok: false; error: string }

export type GiteaLabel = {
  id: number
  name: string
  color: string
  description?: string
}

export type GiteaAssignableUser = {
  id: number
  login: string
  fullName: string
  avatarUrl: string
}

export type GiteaIssueItem = {
  id: number
  number: number
  title: string
  state: 'open' | 'closed'
  url: string
  updatedAt: string
  createdAt: string
  author: string
  labels: GiteaLabel[]
  assignees: string[]
  repoId?: string
}

export type GiteaIssueDetail = GiteaIssueItem & {
  body: string
  comments: PRComment[]
}

export type GiteaIssueListQuery = {
  state?: 'open' | 'closed' | 'all'
  query?: string
  labels?: string
  page?: number
  limit?: number
}

export type GiteaIssueListResult = {
  items: GiteaIssueItem[]
  error?: {
    type: 'not_found' | 'auth' | 'network' | 'unknown'
    message: string
  }
}

export type GiteaCreateIssueInput = {
  title: string
  body?: string
  labels?: number[]
  assignees?: string[]
}

export type GiteaUpdateIssueInput = {
  title?: string
  body?: string
  state?: 'open' | 'closed'
  assignees?: string[]
  labelIds?: number[]
}

export type GiteaIssueCreateResult =
  | { ok: true; issue: GiteaIssueItem }
  | { ok: false; error: string }

export type GiteaPRInlineCommentInput = {
  path: string
  line: number
  body: string
  commitId?: string
}

export type GiteaReviewResolveInput = {
  reviewId: number
  resolved: boolean
  message?: string
}

export type GiteaCreateRepoInput = {
  name: string
  owner?: string | null
  private?: boolean
  autoInit?: boolean
}

export type GiteaCreatedRepo = {
  owner: string
  name: string
  cloneUrl: string
  htmlUrl: string
}

export type GiteaCreateRepoErrorCode =
  | 'unsupported_provider'
  | 'auth_required'
  | 'already_exists'
  | 'validation'
  | 'unknown'

export type GiteaCreateRepoResult =
  | { ok: true; repo: GiteaCreatedRepo }
  | { ok: false; code: GiteaCreateRepoErrorCode; error: string }
