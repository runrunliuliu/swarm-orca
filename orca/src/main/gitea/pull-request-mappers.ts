import type { PRComment } from '../../shared/github/comment-types'
import type { CheckStatus, PRMergeableState } from '../../shared/github/pull-request-types'
import type { GiteaPullRequestDetail } from '../../shared/gitea-types'

export type RawGiteaUser = {
  login?: string | null
  username?: string | null
  full_name?: string | null
  avatar_url?: string | null
}

export type RawGiteaPullRequest = {
  number?: number
  title?: string
  body?: string | null
  state?: string | null
  html_url?: string | null
  updated_at?: string | null
  merged?: boolean | null
  draft?: boolean | null
  mergeable?: boolean | null
  user?: RawGiteaUser | null
  head?: {
    ref?: string | null
    label?: string | null
    sha?: string | null
  } | null
  base?: {
    ref?: string | null
    label?: string | null
    sha?: string | null
  } | null
}

export type RawGiteaIssueComment = {
  id?: number
  body?: string | null
  html_url?: string | null
  created_at?: string | null
  updated_at?: string | null
  user?: RawGiteaUser | null
}

export type GiteaPullRequestInfo = {
  number: number
  title: string
  state: 'open' | 'closed' | 'merged' | 'draft'
  url: string
  status: CheckStatus
  updatedAt: string
  mergeable: PRMergeableState
  headSha?: string
}

export type RawGiteaCombinedStatus = {
  state?: string | null
  statuses?: RawGiteaCommitStatus[] | null
}

export type RawGiteaCommitStatus = {
  status?: string | null
  state?: string | null
}

function classifyGiteaStatus(status: string | null | undefined): CheckStatus {
  switch (status?.trim().toLowerCase()) {
    case 'success':
      return 'success'
    case 'failure':
    case 'error':
    case 'warning':
      return 'failure'
    case 'pending':
      return 'pending'
    case 'skipped':
    case undefined:
    default:
      return 'neutral'
  }
}

export function deriveGiteaCommitStatus(rollup: RawGiteaCombinedStatus | null): CheckStatus {
  if (!rollup) {
    return 'neutral'
  }
  const combined = classifyGiteaStatus(rollup.state)
  if (combined !== 'neutral') {
    return combined
  }
  const statuses = rollup.statuses ?? []
  if (statuses.length === 0) {
    return 'neutral'
  }

  let hasPending = false
  for (const status of statuses) {
    const classified = classifyGiteaStatus(status.status ?? status.state)
    if (classified === 'failure') {
      return 'failure'
    }
    if (classified === 'pending') {
      hasPending = true
    }
  }
  if (hasPending) {
    return 'pending'
  }
  return statuses.every(
    (status) => classifyGiteaStatus(status.status ?? status.state) === 'success'
  )
    ? 'success'
    : 'neutral'
}

export function mapGiteaPullRequestState(
  raw: Pick<RawGiteaPullRequest, 'draft' | 'merged' | 'state'>
): GiteaPullRequestInfo['state'] {
  if (raw.merged) {
    return 'merged'
  }
  // Closed Gitea PRs can still carry the draft flag; terminal state should
  // win so review summaries do not show closed PRs as active drafts.
  if (raw.state?.trim().toLowerCase() === 'closed') {
    return 'closed'
  }
  if (raw.draft) {
    return 'draft'
  }
  return 'open'
}

export function mapGiteaMergeable(value: boolean | null | undefined): PRMergeableState {
  if (value === true) {
    return 'MERGEABLE'
  }
  if (value === false) {
    return 'CONFLICTING'
  }
  return 'UNKNOWN'
}

export function mapGiteaPullRequest(
  raw: RawGiteaPullRequest,
  status: CheckStatus
): GiteaPullRequestInfo | null {
  if (typeof raw.number !== 'number' || !raw.title || !raw.html_url) {
    return null
  }
  const headSha = raw.head?.sha?.trim()
  return {
    number: raw.number,
    title: raw.title,
    state: mapGiteaPullRequestState(raw),
    url: raw.html_url,
    status,
    updatedAt: raw.updated_at ?? '',
    mergeable: mapGiteaMergeable(raw.mergeable),
    ...(headSha ? { headSha } : {})
  }
}

export function mapGiteaIssueComment(raw: RawGiteaIssueComment): PRComment | null {
  if (typeof raw.id !== 'number') {
    return null
  }
  const author =
    raw.user?.login?.trim() || raw.user?.username?.trim() || raw.user?.full_name?.trim() || 'unknown'
  return {
    id: raw.id,
    author,
    authorAvatarUrl: raw.user?.avatar_url?.trim() ?? '',
    body: raw.body ?? '',
    createdAt: raw.created_at ?? raw.updated_at ?? '',
    url: raw.html_url ?? ''
  }
}

export function mapGiteaPullRequestDetail(
  raw: RawGiteaPullRequest,
  status: CheckStatus,
  comments: PRComment[]
): GiteaPullRequestDetail | null {
  const base = mapGiteaPullRequest(raw, status)
  if (!base) {
    return null
  }
  const author =
    raw.user?.login?.trim() || raw.user?.username?.trim() || raw.user?.full_name?.trim() || 'unknown'
  return {
    ...base,
    body: raw.body ?? '',
    headRef: raw.head?.ref?.trim() ?? '',
    baseRef: raw.base?.ref?.trim() ?? '',
    author,
    draft: base.state === 'draft',
    comments
  }
}
