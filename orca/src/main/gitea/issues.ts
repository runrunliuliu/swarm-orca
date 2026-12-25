import type { PRComment } from '../../shared/github/comment-types'
import type {
  GiteaAssignableUser,
  GiteaIssueDetail,
  GiteaIssueItem,
  GiteaIssueListQuery,
  GiteaIssueListResult,
  GiteaLabel
} from '../../shared/gitea-types'
import {
  getHostedReviewLocalGitOptions,
  type HostedReviewExecutionOptions
} from '../source-control/hosted-review-git-options'
import {
  configuredGiteaApiBaseUrl,
  encodedGiteaRepoPath,
  giteaApiUrl,
  requestGiteaJson
} from './client'
import { giteaAuthHeaders } from './gitea-auth-config'
import {
  mapGiteaIssueComment,
  type RawGiteaIssueComment,
  type RawGiteaUser
} from './pull-request-mappers'
import { getGiteaRepoRef } from './repository-ref'
import { resolveGiteaAuthConfig } from './resolve-auth'

export { createGiteaIssue, updateGiteaIssue } from './issue-mutations'

const ISSUE_TIMEOUT_MS = 15_000

type RawGiteaLabel = {
  id?: number
  name?: string | null
  color?: string | null
  description?: string | null
}

export type RawGiteaIssue = {
  id?: number
  number?: number
  title?: string | null
  body?: string | null
  state?: string | null
  html_url?: string | null
  created_at?: string | null
  updated_at?: string | null
  user?: RawGiteaUser | null
  labels?: RawGiteaLabel[] | null
  assignees?: RawGiteaUser[] | null
  pull_request?: unknown
}

export async function readGiteaIssueErrorMessage(response: Response): Promise<string> {
  try {
    const text = (await response.text()).trim()
    if (text) {
      try {
        const parsed = JSON.parse(text) as { message?: unknown }
        if (typeof parsed.message === 'string' && parsed.message.trim()) {
          return parsed.message.trim()
        }
      } catch {
        // Not JSON; return truncated raw text.
      }
      return text.slice(0, 200)
    }
  } catch {
    // Ignore body read errors.
  }
  return `Gitea request failed (HTTP ${response.status})`
}

function mapLabel(raw: RawGiteaLabel): GiteaLabel | null {
  if (typeof raw.id !== 'number' || !raw.name?.trim()) {
    return null
  }
  return {
    id: raw.id,
    name: raw.name.trim(),
    color: (raw.color ?? '').replace(/^#/, ''),
    ...(raw.description?.trim() ? { description: raw.description.trim() } : {})
  }
}

export function mapGiteaIssue(raw: RawGiteaIssue): GiteaIssueItem | null {
  if (typeof raw.number !== 'number' || !raw.title || !raw.html_url || raw.pull_request) {
    return null
  }
  const author =
    raw.user?.login?.trim() || raw.user?.username?.trim() || raw.user?.full_name?.trim() || 'unknown'
  const labels = Array.isArray(raw.labels)
    ? raw.labels.map(mapLabel).filter((label): label is GiteaLabel => label !== null)
    : []
  const assignees = Array.isArray(raw.assignees)
    ? raw.assignees
        .map((u) => u.login?.trim() || u.username?.trim() || '')
        .filter((login) => login.length > 0)
    : []
  return {
    id: typeof raw.id === 'number' ? raw.id : raw.number,
    number: raw.number,
    title: raw.title,
    state: raw.state?.trim().toLowerCase() === 'closed' ? 'closed' : 'open',
    url: raw.html_url,
    updatedAt: raw.updated_at ?? raw.created_at ?? '',
    createdAt: raw.created_at ?? raw.updated_at ?? '',
    author,
    labels,
    assignees
  }
}

export async function listGiteaIssues(
  repoPath: string,
  query: GiteaIssueListQuery = {},
  connectionId?: string | null,
  options: HostedReviewExecutionOptions = {}
): Promise<GiteaIssueListResult> {
  const repo = await getGiteaRepoRef(repoPath, connectionId, getHostedReviewLocalGitOptions(options))
  if (!repo) {
    return {
      items: [],
      error: { type: 'not_found', message: 'Repository does not have a Gitea / Forgejo remote.' }
    }
  }
  const searchParams: Record<string, string | number> = {
    type: 'issues',
    state: query.state ?? 'open',
    page: query.page ?? 1,
    limit: query.limit ?? 50
  }
  if (query.query?.trim()) {
    searchParams.q = query.query.trim()
  }
  if (query.labels?.trim()) {
    searchParams.labels = query.labels.trim()
  }

  const url = giteaApiUrl(
    configuredGiteaApiBaseUrl(repo),
    `/repos/${encodedGiteaRepoPath(repo)}/issues`,
    searchParams
  )
  try {
    const response = await fetch(url, {
      headers: {
        Accept: 'application/json',
        ...giteaAuthHeaders(resolveGiteaAuthConfig())
      },
      signal: AbortSignal.timeout(ISSUE_TIMEOUT_MS)
    })
    if (!response.ok) {
      const message = await readGiteaIssueErrorMessage(response)
      return {
        items: [],
        error: {
          type: response.status === 401 || response.status === 403 ? 'auth' : 'unknown',
          message
        }
      }
    }
    const raw = (await response.json()) as RawGiteaIssue[]
    const items = Array.isArray(raw)
      ? raw.map(mapGiteaIssue).filter((item): item is GiteaIssueItem => item !== null)
      : []
    return { items }
  } catch (error) {
    return {
      items: [],
      error: {
        type: 'network',
        message: error instanceof Error ? error.message : 'Failed to list Gitea issues.'
      }
    }
  }
}

export async function getGiteaIssueDetails(
  repoPath: string,
  issueNumber: number,
  connectionId?: string | null,
  options: HostedReviewExecutionOptions = {}
): Promise<GiteaIssueDetail | null> {
  const repo = await getGiteaRepoRef(repoPath, connectionId, getHostedReviewLocalGitOptions(options))
  if (!repo) {
    return null
  }
  const repoSlug = encodedGiteaRepoPath(repo)
  const index = encodeURIComponent(String(issueNumber))
  const [rawIssue, rawComments] = await Promise.all([
    requestGiteaJson<RawGiteaIssue>(repo, `/repos/${repoSlug}/issues/${index}`, {
      timeoutMs: ISSUE_TIMEOUT_MS
    }),
    requestGiteaJson<RawGiteaIssueComment[]>(repo, `/repos/${repoSlug}/issues/${index}/comments`, {
      timeoutMs: ISSUE_TIMEOUT_MS
    })
  ])
  if (!rawIssue) {
    return null
  }
  const mapped = mapGiteaIssue(rawIssue)
  if (!mapped) {
    return null
  }
  const comments = Array.isArray(rawComments)
    ? rawComments
        .map(mapGiteaIssueComment)
        .filter((comment): comment is PRComment => comment !== null)
    : []
  return {
    ...mapped,
    body: rawIssue.body ?? '',
    comments
  }
}

export async function listGiteaLabels(
  repoPath: string,
  connectionId?: string | null,
  options: HostedReviewExecutionOptions = {}
): Promise<GiteaLabel[]> {
  const repo = await getGiteaRepoRef(repoPath, connectionId, getHostedReviewLocalGitOptions(options))
  if (!repo) {
    return []
  }
  const raw = await requestGiteaJson<RawGiteaLabel[]>(
    repo,
    `/repos/${encodedGiteaRepoPath(repo)}/labels`,
    { timeoutMs: ISSUE_TIMEOUT_MS }
  )
  return Array.isArray(raw)
    ? raw.map(mapLabel).filter((label): label is GiteaLabel => label !== null)
    : []
}

export async function listGiteaAssignableUsers(
  repoPath: string,
  connectionId?: string | null,
  options: HostedReviewExecutionOptions = {}
): Promise<GiteaAssignableUser[]> {
  const repo = await getGiteaRepoRef(repoPath, connectionId, getHostedReviewLocalGitOptions(options))
  if (!repo) {
    return []
  }
  const raw = await requestGiteaJson<(RawGiteaUser & { id?: number })[]>(
    repo,
    `/repos/${encodedGiteaRepoPath(repo)}/assignees`,
    { timeoutMs: ISSUE_TIMEOUT_MS }
  )
  if (!Array.isArray(raw)) {
    return []
  }
  return raw
    .map((user): GiteaAssignableUser | null => {
      const login = user.login?.trim() || user.username?.trim() || ''
      if (!login) {
        return null
      }
      return {
        id: typeof user.id === 'number' ? user.id : 0,
        login,
        fullName: user.full_name?.trim() || login,
        avatarUrl: user.avatar_url?.trim() ?? ''
      }
    })
    .filter((user): user is GiteaAssignableUser => user !== null)
}
