import type { PRComment } from '../../shared/github/comment-types'
import type {
  GiteaCommentMutationResult,
  GiteaMutationResult,
  GiteaPullRequestDetail
} from '../../shared/gitea-types'
import {
  getHostedReviewLocalGitOptions,
  type HostedReviewExecutionOptions
} from '../source-control/hosted-review-git-options'
import { cancelUnreadResponseBody } from '../lib/unread-response-body'
import {
  configuredGiteaApiBaseUrl,
  encodedGiteaRepoPath,
  getGiteaCommitStatus,
  giteaApiUrl,
  requestGiteaJson
} from './client'
import { giteaAuthHeaders } from './gitea-auth-config'
import {
  mapGiteaIssueComment,
  mapGiteaPullRequestDetail,
  type RawGiteaIssueComment,
  type RawGiteaPullRequest
} from './pull-request-mappers'
import { getGiteaRepoRef, type GiteaRepoRef } from './repository-ref'
import { resolveGiteaAuthConfig } from './resolve-auth'

const COMMENT_TIMEOUT_MS = 15_000

async function extractGiteaErrorMessage(response: Response): Promise<string> {
  try {
    const text = (await response.text()).trim()
    if (text) {
      try {
        const parsed = JSON.parse(text) as { message?: unknown }
        if (typeof parsed.message === 'string' && parsed.message.trim()) {
          return parsed.message.trim()
        }
      } catch {
        // Not JSON; fall back to raw text below.
      }
      return text.slice(0, 200)
    }
  } catch {
    // Ignore body read errors.
  }
  return `Gitea request failed (HTTP ${response.status})`
}

function mutationHeaders(): Record<string, string> {
  return {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    ...giteaAuthHeaders(resolveGiteaAuthConfig())
  }
}

async function resolveRepo(
  repoPath: string,
  connectionId?: string | null,
  options: HostedReviewExecutionOptions = {}
): Promise<GiteaRepoRef | null> {
  return getGiteaRepoRef(repoPath, connectionId, getHostedReviewLocalGitOptions(options))
}

export async function listGiteaPullRequestComments(
  repoPath: string,
  prNumber: number,
  connectionId?: string | null,
  options: HostedReviewExecutionOptions = {}
): Promise<PRComment[]> {
  const repo = await resolveRepo(repoPath, connectionId, options)
  if (!repo) {
    return []
  }
  const rawComments = await requestGiteaJson<RawGiteaIssueComment[]>(
    repo,
    `/repos/${encodedGiteaRepoPath(repo)}/issues/${encodeURIComponent(String(prNumber))}/comments`,
    { timeoutMs: COMMENT_TIMEOUT_MS }
  )
  if (!Array.isArray(rawComments)) {
    return []
  }
  return rawComments
    .map(mapGiteaIssueComment)
    .filter((comment): comment is PRComment => comment !== null)
}

export async function getGiteaPullRequestDetails(
  repoPath: string,
  prNumber: number,
  connectionId?: string | null,
  options: HostedReviewExecutionOptions = {}
): Promise<GiteaPullRequestDetail | null> {
  const repo = await resolveRepo(repoPath, connectionId, options)
  if (!repo) {
    return null
  }
  const repoSlug = encodedGiteaRepoPath(repo)
  const index = encodeURIComponent(String(prNumber))
  const [rawPr, rawComments] = await Promise.all([
    requestGiteaJson<RawGiteaPullRequest>(repo, `/repos/${repoSlug}/pulls/${index}`, {
      timeoutMs: COMMENT_TIMEOUT_MS
    }),
    requestGiteaJson<RawGiteaIssueComment[]>(repo, `/repos/${repoSlug}/issues/${index}/comments`, {
      timeoutMs: COMMENT_TIMEOUT_MS
    })
  ])
  if (!rawPr) {
    return null
  }
  const status = await getGiteaCommitStatus(repo, rawPr.head?.sha?.trim())
  const comments = Array.isArray(rawComments)
    ? rawComments
        .map(mapGiteaIssueComment)
        .filter((comment): comment is PRComment => comment !== null)
    : []
  return mapGiteaPullRequestDetail(rawPr, status, comments)
}

export async function addGiteaPullRequestComment(
  repoPath: string,
  prNumber: number,
  body: string,
  connectionId?: string | null,
  options: HostedReviewExecutionOptions = {}
): Promise<GiteaCommentMutationResult> {
  const trimmed = body.trim()
  if (!trimmed) {
    return { ok: false, error: 'Comment body cannot be empty.' }
  }
  const repo = await resolveRepo(repoPath, connectionId, options)
  if (!repo) {
    return { ok: false, error: 'Repository does not have a Gitea / Forgejo remote.' }
  }
  const url = giteaApiUrl(
    configuredGiteaApiBaseUrl(repo),
    `/repos/${encodedGiteaRepoPath(repo)}/issues/${encodeURIComponent(String(prNumber))}/comments`
  )
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: mutationHeaders(),
      body: JSON.stringify({ body: trimmed }),
      signal: AbortSignal.timeout(COMMENT_TIMEOUT_MS)
    })
    if (!response.ok) {
      return { ok: false, error: await extractGiteaErrorMessage(response) }
    }
    const raw = (await response.json()) as RawGiteaIssueComment
    const comment = mapGiteaIssueComment(raw)
    if (!comment) {
      return { ok: false, error: 'Gitea returned an unexpected comment response.' }
    }
    return { ok: true, comment }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'Failed to post Gitea comment.'
    }
  }
}

export async function updateGiteaPullRequestComment(
  repoPath: string,
  commentId: number,
  body: string,
  connectionId?: string | null,
  options: HostedReviewExecutionOptions = {}
): Promise<GiteaCommentMutationResult> {
  const trimmed = body.trim()
  if (!trimmed) {
    return { ok: false, error: 'Comment body cannot be empty.' }
  }
  const repo = await resolveRepo(repoPath, connectionId, options)
  if (!repo) {
    return { ok: false, error: 'Repository does not have a Gitea / Forgejo remote.' }
  }
  const url = giteaApiUrl(
    configuredGiteaApiBaseUrl(repo),
    `/repos/${encodedGiteaRepoPath(repo)}/issues/comments/${encodeURIComponent(commentId)}`
  )
  try {
    const response = await fetch(url, {
      method: 'PATCH',
      headers: mutationHeaders(),
      body: JSON.stringify({ body: trimmed }),
      signal: AbortSignal.timeout(COMMENT_TIMEOUT_MS)
    })
    if (!response.ok) {
      return { ok: false, error: await extractGiteaErrorMessage(response) }
    }
    const raw = (await response.json()) as RawGiteaIssueComment
    const comment = mapGiteaIssueComment(raw)
    if (!comment) {
      return { ok: false, error: 'Gitea returned an unexpected comment response.' }
    }
    return { ok: true, comment }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'Failed to update Gitea comment.'
    }
  }
}

export async function deleteGiteaPullRequestComment(
  repoPath: string,
  commentId: number,
  connectionId?: string | null,
  options: HostedReviewExecutionOptions = {}
): Promise<GiteaMutationResult> {
  const repo = await resolveRepo(repoPath, connectionId, options)
  if (!repo) {
    return { ok: false, error: 'Repository does not have a Gitea / Forgejo remote.' }
  }
  const url = giteaApiUrl(
    configuredGiteaApiBaseUrl(repo),
    `/repos/${encodedGiteaRepoPath(repo)}/issues/comments/${encodeURIComponent(commentId)}`
  )
  try {
    const response = await fetch(url, {
      method: 'DELETE',
      headers: mutationHeaders(),
      signal: AbortSignal.timeout(COMMENT_TIMEOUT_MS)
    })
    if (!response.ok) {
      return { ok: false, error: await extractGiteaErrorMessage(response) }
    }
    await cancelUnreadResponseBody(response)
    return { ok: true }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'Failed to delete Gitea comment.'
    }
  }
}
