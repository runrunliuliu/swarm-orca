import type { PRCheckDetail, PRCheckRunDetails } from '../../shared/github/check-types'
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
import type { RawGiteaCombinedStatus, RawGiteaPullRequest } from './pull-request-mappers'
import { getGiteaRepoRef } from './repository-ref'
import { resolveGiteaAuthConfig } from './resolve-auth'

const CHECKS_TIMEOUT_MS = 15_000
const MAX_LOG_TAIL_CHARS = 24_000

type RawGiteaActionTask = {
  id?: number
  name?: string | null
  display_title?: string | null
  status?: string | null
  head_sha?: string | null
  url?: string | null
  html_url?: string | null
  run_started_at?: string | null
  updated_at?: string | null
}

type RawGiteaActionTasksResponse = {
  workflow_runs?: RawGiteaActionTask[] | null
  total_count?: number
}

function mapGiteaStatusToCheck(
  rawStatus: string | null | undefined
): Pick<PRCheckDetail, 'status' | 'conclusion'> {
  switch (rawStatus?.trim().toLowerCase()) {
    case 'success':
      return { status: 'completed', conclusion: 'success' }
    case 'failure':
    case 'error':
      return { status: 'completed', conclusion: 'failure' }
    case 'cancelled':
    case 'canceled':
      return { status: 'completed', conclusion: 'cancelled' }
    case 'skipped':
      return { status: 'completed', conclusion: 'skipped' }
    case 'running':
    case 'in_progress':
      return { status: 'in_progress', conclusion: 'pending' }
    case 'waiting':
    case 'queued':
    case 'pending':
      return { status: 'queued', conclusion: 'pending' }
    default:
      return { status: 'completed', conclusion: 'neutral' }
  }
}

export async function listGiteaPullRequestChecks(
  repoPath: string,
  prNumber: number,
  headSha?: string | null,
  connectionId?: string | null,
  options: HostedReviewExecutionOptions = {}
): Promise<PRCheckDetail[]> {
  const repo = await getGiteaRepoRef(repoPath, connectionId, getHostedReviewLocalGitOptions(options))
  if (!repo) {
    return []
  }
  const repoSlug = encodedGiteaRepoPath(repo)
  let sha = headSha?.trim() || ''
  if (!sha) {
    const pr = await requestGiteaJson<RawGiteaPullRequest>(
      repo,
      `/repos/${repoSlug}/pulls/${encodeURIComponent(String(prNumber))}`,
      { timeoutMs: CHECKS_TIMEOUT_MS }
    )
    sha = pr?.head?.sha?.trim() ?? ''
  }

  const [combinedStatus, actionsTasks] = await Promise.all([
    sha
      ? requestGiteaJson<RawGiteaCombinedStatus & { statuses?: { context?: string; status?: string; state?: string; target_url?: string }[] }>(
          repo,
          `/repos/${repoSlug}/commits/${encodeURIComponent(sha)}/status`,
          { timeoutMs: CHECKS_TIMEOUT_MS }
        )
      : Promise.resolve(null),
    requestGiteaJson<RawGiteaActionTasksResponse>(repo, `/repos/${repoSlug}/actions/tasks`, {
      timeoutMs: CHECKS_TIMEOUT_MS
    })
  ])

  const checks: PRCheckDetail[] = []
  const seenNames = new Set<string>()

  const tasks = Array.isArray(actionsTasks?.workflow_runs) ? actionsTasks.workflow_runs : []
  for (const task of tasks) {
    if (sha && task.head_sha && task.head_sha.trim() !== sha) {
      continue
    }
    const name = task.name?.trim() || task.display_title?.trim() || `Action #${task.id ?? ''}`
    const mapped = mapGiteaStatusToCheck(task.status)
    checks.push({
      name,
      status: mapped.status,
      conclusion: mapped.conclusion,
      url: task.html_url?.trim() || task.url?.trim() || null,
      ...(typeof task.id === 'number' ? { giteaJobId: task.id } : {})
    })
    seenNames.add(name.toLowerCase())
  }

  const statuses = Array.isArray(combinedStatus?.statuses) ? combinedStatus.statuses : []
  for (const statusEntry of statuses) {
    const raw = statusEntry as {
      context?: string | null
      status?: string | null
      state?: string | null
      target_url?: string | null
    }
    const name = raw.context?.trim() || 'Commit status'
    if (seenNames.has(name.toLowerCase())) {
      continue
    }
    const mapped = mapGiteaStatusToCheck(raw.status ?? raw.state)
    checks.push({
      name,
      status: mapped.status,
      conclusion: mapped.conclusion,
      url: raw.target_url?.trim() || null
    })
  }

  return checks
}

export async function getGiteaActionJobLogDetails(
  repoPath: string,
  jobId: number,
  checkName?: string,
  url?: string | null,
  connectionId?: string | null,
  options: HostedReviewExecutionOptions = {}
): Promise<PRCheckRunDetails | null> {
  const repo = await getGiteaRepoRef(repoPath, connectionId, getHostedReviewLocalGitOptions(options))
  if (!repo) {
    return null
  }
  const logUrl = giteaApiUrl(
    configuredGiteaApiBaseUrl(repo),
    `/repos/${encodedGiteaRepoPath(repo)}/actions/jobs/${encodeURIComponent(String(jobId))}/logs`
  )
  try {
    const response = await fetch(logUrl, {
      headers: {
        Accept: 'text/plain, application/json',
        ...giteaAuthHeaders(resolveGiteaAuthConfig())
      },
      signal: AbortSignal.timeout(CHECKS_TIMEOUT_MS)
    })
    if (!response.ok) {
      await cancelUnreadResponseBody(response)
      return null
    }
    const fullText = await response.text()
    const logTail =
      fullText.length > MAX_LOG_TAIL_CHARS ? fullText.slice(-MAX_LOG_TAIL_CHARS) : fullText
    const name = checkName?.trim() || `Action job #${jobId}`
    return {
      name,
      status: 'completed',
      conclusion: null,
      url: url ?? null,
      detailsUrl: url ?? null,
      startedAt: null,
      completedAt: null,
      title: name,
      summary: null,
      text: null,
      annotations: [],
      jobs: [
        {
          id: jobId,
          name,
          status: 'completed',
          conclusion: null,
          startedAt: null,
          completedAt: null,
          url: url ?? null,
          logTail,
          steps: []
        }
      ]
    }
  } catch {
    return null
  }
}
