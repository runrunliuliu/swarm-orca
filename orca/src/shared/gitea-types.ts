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
