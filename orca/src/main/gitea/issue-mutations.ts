import type {
  GiteaCreateIssueInput,
  GiteaIssueCreateResult,
  GiteaMutationResult,
  GiteaUpdateIssueInput
} from '../../shared/gitea-types'
import {
  getHostedReviewLocalGitOptions,
  type HostedReviewExecutionOptions
} from '../source-control/hosted-review-git-options'
import { cancelUnreadResponseBody } from '../lib/unread-response-body'
import { configuredGiteaApiBaseUrl, encodedGiteaRepoPath, giteaApiUrl } from './client'
import { giteaAuthHeaders } from './gitea-auth-config'
import { mapGiteaIssue, readGiteaIssueErrorMessage, type RawGiteaIssue } from './issues'
import { getGiteaRepoRef } from './repository-ref'
import { resolveGiteaAuthConfig } from './resolve-auth'

const ISSUE_MUTATION_TIMEOUT_MS = 15_000

function mutationHeaders(): Record<string, string> {
  return {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    ...giteaAuthHeaders(resolveGiteaAuthConfig())
  }
}

export async function createGiteaIssue(
  repoPath: string,
  input: GiteaCreateIssueInput,
  connectionId?: string | null,
  options: HostedReviewExecutionOptions = {}
): Promise<GiteaIssueCreateResult> {
  const title = input.title.trim()
  if (!title) {
    return { ok: false, error: 'Issue title is required.' }
  }
  const repo = await getGiteaRepoRef(repoPath, connectionId, getHostedReviewLocalGitOptions(options))
  if (!repo) {
    return { ok: false, error: 'Repository does not have a Gitea / Forgejo remote.' }
  }
  const url = giteaApiUrl(
    configuredGiteaApiBaseUrl(repo),
    `/repos/${encodedGiteaRepoPath(repo)}/issues`
  )
  const payload: Record<string, unknown> = {
    title,
    body: input.body ?? '',
    ...(input.labels && input.labels.length > 0 ? { labels: input.labels } : {}),
    ...(input.assignees && input.assignees.length > 0 ? { assignees: input.assignees } : {})
  }
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: mutationHeaders(),
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(ISSUE_MUTATION_TIMEOUT_MS)
    })
    if (!response.ok) {
      return { ok: false, error: await readGiteaIssueErrorMessage(response) }
    }
    const raw = (await response.json()) as RawGiteaIssue
    const issue = mapGiteaIssue(raw)
    if (!issue) {
      return { ok: false, error: 'Gitea returned an unexpected issue response.' }
    }
    return { ok: true, issue }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'Failed to create Gitea issue.'
    }
  }
}

export async function updateGiteaIssue(
  repoPath: string,
  issueNumber: number,
  updates: GiteaUpdateIssueInput,
  connectionId?: string | null,
  options: HostedReviewExecutionOptions = {}
): Promise<GiteaMutationResult> {
  const repo = await getGiteaRepoRef(repoPath, connectionId, getHostedReviewLocalGitOptions(options))
  if (!repo) {
    return { ok: false, error: 'Repository does not have a Gitea / Forgejo remote.' }
  }
  const repoSlug = encodedGiteaRepoPath(repo)
  const index = encodeURIComponent(String(issueNumber))
  const payload: Record<string, unknown> = {}
  if (updates.title !== undefined) {
    const trimmed = updates.title.trim()
    if (!trimmed) {
      return { ok: false, error: 'Issue title cannot be empty.' }
    }
    payload.title = trimmed
  }
  if (updates.body !== undefined) {
    payload.body = updates.body
  }
  if (updates.state !== undefined) {
    payload.state = updates.state
  }
  if (updates.assignees !== undefined) {
    payload.assignees = updates.assignees
  }

  try {
    if (Object.keys(payload).length > 0) {
      const patchUrl = giteaApiUrl(
        configuredGiteaApiBaseUrl(repo),
        `/repos/${repoSlug}/issues/${index}`
      )
      const response = await fetch(patchUrl, {
        method: 'PATCH',
        headers: mutationHeaders(),
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(ISSUE_MUTATION_TIMEOUT_MS)
      })
      if (!response.ok) {
        return { ok: false, error: await readGiteaIssueErrorMessage(response) }
      }
      await cancelUnreadResponseBody(response)
    }

    if (updates.labelIds !== undefined) {
      const labelsUrl = giteaApiUrl(
        configuredGiteaApiBaseUrl(repo),
        `/repos/${repoSlug}/issues/${index}/labels`
      )
      const response = await fetch(labelsUrl, {
        method: 'PUT',
        headers: mutationHeaders(),
        body: JSON.stringify({ labels: updates.labelIds }),
        signal: AbortSignal.timeout(ISSUE_MUTATION_TIMEOUT_MS)
      })
      if (!response.ok) {
        return { ok: false, error: await readGiteaIssueErrorMessage(response) }
      }
      await cancelUnreadResponseBody(response)
    }

    return { ok: true }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'Failed to update Gitea issue.'
    }
  }
}
