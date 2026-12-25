import type { PRComment } from '../../shared/github/comment-types'
import type {
  GiteaCommentMutationResult,
  GiteaMutationResult,
  GiteaPRInlineCommentInput,
  GiteaReviewResolveInput
} from '../../shared/gitea-types'
import {
  getHostedReviewLocalGitOptions,
  type HostedReviewExecutionOptions
} from '../source-control/hosted-review-git-options'
import { cancelUnreadResponseBody } from '../lib/unread-response-body'
import {
  configuredGiteaApiBaseUrl,
  encodedGiteaRepoPath,
  giteaApiUrl,
  requestGiteaJson
} from './client'
import { giteaAuthHeaders } from './gitea-auth-config'
import type { RawGiteaUser } from './pull-request-mappers'
import { getGiteaRepoRef } from './repository-ref'
import { resolveGiteaAuthConfig } from './resolve-auth'

const REVIEW_TIMEOUT_MS = 15_000

type RawGiteaReview = {
  id?: number
  state?: string | null
  dismissed?: boolean | null
  body?: string | null
  html_url?: string | null
  submitted_at?: string | null
  user?: RawGiteaUser | null
}

type RawGiteaReviewComment = {
  id?: number
  body?: string | null
  path?: string | null
  position?: number | null
  original_position?: number | null
  html_url?: string | null
  created_at?: string | null
  updated_at?: string | null
  pull_request_review_id?: number | null
  resolver?: RawGiteaUser | null
  user?: RawGiteaUser | null
}

function reviewHeaders(): Record<string, string> {
  return {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    ...giteaAuthHeaders(resolveGiteaAuthConfig())
  }
}

async function readReviewError(response: Response): Promise<string> {
  try {
    const text = (await response.text()).trim()
    if (text) {
      try {
        const parsed = JSON.parse(text) as { message?: unknown }
        if (typeof parsed.message === 'string' && parsed.message.trim()) {
          return parsed.message.trim()
        }
      } catch {
        // Not JSON; fall through to raw text.
      }
      return text.slice(0, 200)
    }
  } catch {
    // Ignore body read failures.
  }
  return `Gitea review request failed (HTTP ${response.status})`
}

function mapReviewComment(raw: RawGiteaReviewComment, review: RawGiteaReview): PRComment | null {
  if (typeof raw.id !== 'number') {
    return null
  }
  const author =
    raw.user?.login?.trim() || raw.user?.username?.trim() || raw.user?.full_name?.trim() || 'unknown'
  const line =
    typeof raw.position === 'number' && raw.position > 0
      ? raw.position
      : typeof raw.original_position === 'number' && raw.original_position > 0
        ? raw.original_position
        : undefined
  const reviewId = raw.pull_request_review_id ?? review.id
  return {
    id: raw.id,
    author,
    authorAvatarUrl: raw.user?.avatar_url?.trim() ?? '',
    body: raw.body ?? '',
    createdAt: raw.created_at ?? raw.updated_at ?? review.submitted_at ?? '',
    url: raw.html_url ?? review.html_url ?? '',
    ...(raw.path?.trim() ? { path: raw.path.trim() } : {}),
    ...(line !== undefined ? { line } : {}),
    ...(typeof reviewId === 'number' ? { threadId: `gitea-review:${reviewId}` } : {}),
    isResolved: Boolean(review.dismissed || raw.resolver)
  }
}

export function parseGiteaReviewThreadId(threadId: string): number | null {
  const match = /^gitea-review:(\d+)$/.exec(threadId.trim())
  if (!match) {
    return null
  }
  const parsed = Number.parseInt(match[1], 10)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null
}

export async function listGiteaPullRequestReviewComments(
  repoPath: string,
  prNumber: number,
  connectionId?: string | null,
  options: HostedReviewExecutionOptions = {}
): Promise<PRComment[]> {
  const repo = await getGiteaRepoRef(repoPath, connectionId, getHostedReviewLocalGitOptions(options))
  if (!repo) {
    return []
  }
  const repoSlug = encodedGiteaRepoPath(repo)
  const index = encodeURIComponent(String(prNumber))
  const reviews = await requestGiteaJson<RawGiteaReview[]>(
    repo,
    `/repos/${repoSlug}/pulls/${index}/reviews`,
    { timeoutMs: REVIEW_TIMEOUT_MS }
  )
  if (!Array.isArray(reviews) || reviews.length === 0) {
    return []
  }

  const perReview = await Promise.all(
    reviews
      .filter((r): r is RawGiteaReview & { id: number } => typeof r.id === 'number')
      .map(async (review) => {
        const rawComments = await requestGiteaJson<RawGiteaReviewComment[]>(
          repo,
          `/repos/${repoSlug}/pulls/${index}/reviews/${encodeURIComponent(String(review.id))}/comments`,
          { timeoutMs: REVIEW_TIMEOUT_MS }
        )
        if (!Array.isArray(rawComments)) {
          return []
        }
        return rawComments
          .map((comment) => mapReviewComment(comment, review))
          .filter((comment): comment is PRComment => comment !== null)
      })
  )
  return perReview.flat()
}

export async function addGiteaPullRequestInlineComment(
  repoPath: string,
  prNumber: number,
  input: GiteaPRInlineCommentInput,
  connectionId?: string | null,
  options: HostedReviewExecutionOptions = {}
): Promise<GiteaCommentMutationResult> {
  const path = input.path.trim()
  const body = input.body.trim()
  if (!path || !body || !Number.isInteger(input.line) || input.line <= 0) {
    return { ok: false, error: 'File path, positive line number, and comment body are required.' }
  }
  const repo = await getGiteaRepoRef(repoPath, connectionId, getHostedReviewLocalGitOptions(options))
  if (!repo) {
    return { ok: false, error: 'Repository does not have a Gitea / Forgejo remote.' }
  }

  const url = giteaApiUrl(
    configuredGiteaApiBaseUrl(repo),
    `/repos/${encodedGiteaRepoPath(repo)}/pulls/${encodeURIComponent(String(prNumber))}/reviews`
  )
  const payload = {
    event: 'COMMENT',
    ...(input.commitId?.trim() ? { commit_id: input.commitId.trim() } : {}),
    comments: [{ path, new_position: input.line, body }]
  }
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: reviewHeaders(),
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(REVIEW_TIMEOUT_MS)
    })
    if (!response.ok) {
      return { ok: false, error: await readReviewError(response) }
    }
    const createdReview = (await response.json()) as RawGiteaReview
    const author =
      createdReview.user?.login?.trim() ||
      createdReview.user?.username?.trim() ||
      createdReview.user?.full_name?.trim() ||
      'unknown'
    return {
      ok: true,
      comment: {
        id: createdReview.id ?? Date.now(),
        author,
        authorAvatarUrl: createdReview.user?.avatar_url?.trim() ?? '',
        body,
        createdAt: createdReview.submitted_at ?? new Date().toISOString(),
        url: createdReview.html_url ?? '',
        path,
        line: input.line,
        ...(typeof createdReview.id === 'number'
          ? { threadId: `gitea-review:${createdReview.id}` }
          : {}),
        isResolved: false
      }
    }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'Failed to post inline review comment.'
    }
  }
}

export async function resolveGiteaPullRequestReview(
  repoPath: string,
  prNumber: number,
  input: GiteaReviewResolveInput,
  connectionId?: string | null,
  options: HostedReviewExecutionOptions = {}
): Promise<GiteaMutationResult> {
  const repo = await getGiteaRepoRef(repoPath, connectionId, getHostedReviewLocalGitOptions(options))
  if (!repo) {
    return { ok: false, error: 'Repository does not have a Gitea / Forgejo remote.' }
  }
  const action = input.resolved ? 'dismissals' : 'undismissals'
  const url = giteaApiUrl(
    configuredGiteaApiBaseUrl(repo),
    `/repos/${encodedGiteaRepoPath(repo)}/pulls/${encodeURIComponent(String(prNumber))}/reviews/${encodeURIComponent(String(input.reviewId))}/${action}`
  )
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: reviewHeaders(),
      body: JSON.stringify(input.resolved ? { message: input.message ?? 'Resolved in Orca' } : {}),
      signal: AbortSignal.timeout(REVIEW_TIMEOUT_MS)
    })
    if (!response.ok) {
      return { ok: false, error: await readReviewError(response) }
    }
    await cancelUnreadResponseBody(response)
    return { ok: true }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'Failed to update review resolution.'
    }
  }
}
