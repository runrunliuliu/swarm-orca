import { getGiteaIssueDetails } from '../../../gitea/issues'
import { getGiteaRepoRef, type GiteaRepoRef } from '../../../gitea/repository-ref'
import { getRepoExecutionHostId } from '../../../../shared/execution-host'
import type { Repo } from '../../../../shared/repo-types'
import {
  normalizeTaskSourceContext,
  type TaskSourceContext
} from '../../../../shared/task-source-context'
import type { WorkspaceLinkedItem } from '../../../../shared/worktree/types'

export type ResolvedGiteaIssueBinding = {
  linkedWorkItem: WorkspaceLinkedItem
  linkedTaskSourceContext: TaskSourceContext | null
}

function buildFallbackGiteaIssueUrl(giteaRef: GiteaRepoRef, issueNumber: number): string {
  return `${giteaRef.webBaseUrl.replace(/\/+$/, '')}/${encodeURIComponent(giteaRef.owner)}/${encodeURIComponent(giteaRef.repo)}/issues/${issueNumber}`
}

/**
 * Resolves a numeric `--issue <n>` flag against a repository's origin remote.
 * Returns a Gitea/Forgejo `linkedWorkItem` + `linkedTaskSourceContext` when the
 * repo is identified as Gitea/Forgejo; returns `null` for GitHub/other repos so
 * callers keep their existing GitHub `linkedIssue` path untouched.
 */
export async function resolveGiteaIssueBindingForRepo(
  repo: Pick<Repo, 'id' | 'path' | 'connectionId' | 'executionHostId'> | null | undefined,
  issueNumber: number,
  existingSourceContext?: TaskSourceContext | null
): Promise<ResolvedGiteaIssueBinding | null> {
  if (!repo?.path || !Number.isSafeInteger(issueNumber) || issueNumber <= 0) {
    return null
  }
  const giteaRef = await getGiteaRepoRef(repo.path, repo.connectionId ?? null).catch(() => null)
  if (!giteaRef) {
    return null
  }
  const detail = await getGiteaIssueDetails(
    repo.path,
    issueNumber,
    repo.connectionId ?? null
  ).catch(() => null)

  const linkedWorkItem: WorkspaceLinkedItem = {
    provider: 'gitea',
    type: 'issue',
    number: issueNumber,
    title: detail?.title || `Issue #${issueNumber}`,
    url: detail?.url || buildFallbackGiteaIssueUrl(giteaRef, issueNumber),
    repoId: repo.id
  }

  const linkedTaskSourceContext =
    existingSourceContext?.provider === 'gitea'
      ? existingSourceContext
      : normalizeTaskSourceContext({
          provider: 'gitea',
          projectId: repo.id,
          hostId: getRepoExecutionHostId(repo),
          repoId: repo.id
        })

  return { linkedWorkItem, linkedTaskSourceContext }
}
