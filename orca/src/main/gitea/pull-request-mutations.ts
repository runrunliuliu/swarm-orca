import type {
  GiteaMutationResult,
  GiteaPRMergeInput,
  GiteaPRUpdateInput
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
  invalidateGiteaPullRequestScanForRepo,
  requestGiteaJson
} from './client'
import { giteaAuthHeaders } from './gitea-auth-config'
import type { RawGiteaPullRequest } from './pull-request-mappers'
import { getGiteaRepoRef } from './repository-ref'
import { resolveGiteaAuthConfig } from './resolve-auth'

const MUTATION_TIMEOUT_MS = 20_000
const MERGE_TIMEOUT_MS = 30_000

// Gitea/Forgejo represent draft PRs by prefixing the title with WIP:/Draft:.
const GITEA_DRAFT_TITLE_PREFIX = /^(?:\[(?:wip|draft)\]\s*|(?:wip|draft):\s*)+/i

export function stripGiteaDraftPrefix(title: string): string {
  const stripped = title.replace(GITEA_DRAFT_TITLE_PREFIX, '').trim()
  return stripped.length > 0 ? stripped : title.trim()
}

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
        // Not JSON; fall through to raw text.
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

export async function updateGiteaPullRequest(
  repoPath: string,
  prNumber: number,
  updates: GiteaPRUpdateInput,
  connectionId?: string | null,
  options: HostedReviewExecutionOptions = {}
): Promise<GiteaMutationResult> {
  const repo = await getGiteaRepoRef(repoPath, connectionId, getHostedReviewLocalGitOptions(options))
  if (!repo) {
    return { ok: false, error: 'Repository does not have a Gitea / Forgejo remote.' }
  }

  const repoSlug = encodedGiteaRepoPath(repo)
  const index = encodeURIComponent(String(prNumber))
  const payload: Record<string, unknown> = {}

  if (updates.title !== undefined) {
    const trimmed = updates.title.trim()
    if (!trimmed) {
      return { ok: false, error: 'Pull request title cannot be empty.' }
    }
    payload.title = updates.readyForReview ? stripGiteaDraftPrefix(trimmed) : trimmed
  } else if (updates.readyForReview) {
    const current = await requestGiteaJson<RawGiteaPullRequest>(
      repo,
      `/repos/${repoSlug}/pulls/${index}`,
      { timeoutMs: MUTATION_TIMEOUT_MS }
    )
    if (!current?.title) {
      return { ok: false, error: 'Could not load pull request title to mark ready for review.' }
    }
    payload.title = stripGiteaDraftPrefix(current.title)
  }

  if (updates.body !== undefined) {
    payload.body = updates.body
  }
  if (updates.base !== undefined) {
    const trimmedBase = updates.base.trim()
    if (!trimmedBase) {
      return { ok: false, error: 'Base branch cannot be empty.' }
    }
    payload.base = trimmedBase
  }
  if (updates.state !== undefined) {
    payload.state = updates.state
  }

  if (Object.keys(payload).length === 0) {
    return { ok: true }
  }

  const url = giteaApiUrl(configuredGiteaApiBaseUrl(repo), `/repos/${repoSlug}/pulls/${index}`)
  try {
    const response = await fetch(url, {
      method: 'PATCH',
      headers: mutationHeaders(),
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(MUTATION_TIMEOUT_MS)
    })
    if (!response.ok) {
      return { ok: false, error: await extractGiteaErrorMessage(response) }
    }
    await cancelUnreadResponseBody(response)
    invalidateGiteaPullRequestScanForRepo(repo)
    return { ok: true }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'Failed to update Gitea pull request.'
    }
  }
}

export function closeGiteaPullRequest(
  repoPath: string,
  prNumber: number,
  connectionId?: string | null,
  options: HostedReviewExecutionOptions = {}
): Promise<GiteaMutationResult> {
  return updateGiteaPullRequest(repoPath, prNumber, { state: 'closed' }, connectionId, options)
}

export function reopenGiteaPullRequest(
  repoPath: string,
  prNumber: number,
  connectionId?: string | null,
  options: HostedReviewExecutionOptions = {}
): Promise<GiteaMutationResult> {
  return updateGiteaPullRequest(repoPath, prNumber, { state: 'open' }, connectionId, options)
}

export async function mergeGiteaPullRequest(
  repoPath: string,
  prNumber: number,
  input: GiteaPRMergeInput = {},
  connectionId?: string | null,
  options: HostedReviewExecutionOptions = {}
): Promise<GiteaMutationResult> {
  const repo = await getGiteaRepoRef(repoPath, connectionId, getHostedReviewLocalGitOptions(options))
  if (!repo) {
    return { ok: false, error: 'Repository does not have a Gitea / Forgejo remote.' }
  }

  const method = input.method ?? 'merge'
  const payload: Record<string, unknown> = {
    Do: method,
    ...(input.deleteBranchAfterMerge !== undefined
      ? { delete_branch_after_merge: input.deleteBranchAfterMerge }
      : {}),
    ...(input.title?.trim() ? { MergeTitleField: input.title.trim() } : {}),
    ...(input.message?.trim() ? { MergeMessageField: input.message.trim() } : {})
  }

  const url = giteaApiUrl(
    configuredGiteaApiBaseUrl(repo),
    `/repos/${encodedGiteaRepoPath(repo)}/pulls/${encodeURIComponent(String(prNumber))}/merge`
  )
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: mutationHeaders(),
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(MERGE_TIMEOUT_MS)
    })
    if (!response.ok) {
      return { ok: false, error: await extractGiteaErrorMessage(response) }
    }
    // Gitea/Forgejo returns 200 OK with an empty body on merge success.
    await cancelUnreadResponseBody(response)
    invalidateGiteaPullRequestScanForRepo(repo)
    return { ok: true }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'Failed to merge Gitea pull request.'
    }
  }
}
