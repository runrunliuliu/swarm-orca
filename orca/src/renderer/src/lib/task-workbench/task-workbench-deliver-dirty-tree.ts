import { useAppStore } from '@/store'
import { getConnectionId } from '@/lib/connection-context'
import { getSettingsForWorktreeRuntimeOwner } from '@/lib/worktree-runtime-owner'
import { findRepoForHost } from '@/store/slices/repo-host-identity'
import { findWorktreeById } from '@/store/slices/worktree-helpers'
import { getRuntimeGitStatus } from '@/runtime/runtime-git-client'
import { isFolderRepo } from '../../../../shared/repo-kind'
import { parseExecutionHostId } from '../../../../shared/execution-host'
import type { GitStatusResult } from '../../../../shared/git-status-types'

/**
 * The manual Deliver confirmation's read-only dirty-tree fact (issue #728):
 * how many uncommitted paths the target worktree carries when the panel opens,
 * so the operator sees the `worktree_dirty` preflight is coming and may
 * explicitly authorize the commit step. Counts are distinct paths — a file
 * staged and modified again is one change, not two — and `complete` is false
 * when the status read hit its entry cap, so a truncated listing is never
 * reported as an exact count.
 *
 * `undefined` is the only "no dirty tree" answer the callers get: a clean
 * read, a pending read, a failed read and a non-git workspace all collapse to
 * it, because none of them may offer the commit authorization — the delivery
 * agent's own `preflight` stays the authoritative check either way.
 */
export type TaskWorkbenchDeliverDirtyTree = {
  worktreeId: string
  modified: number
  untracked: number
  /** False when the status listing was truncated (`didHitLimit`); the counts
   *  are then a lower bound and the notice must say so. */
  complete: boolean
}

/** The attention-row shape the confirm panel renders; declared here so the
 *  lib stays free of a component import (the panel's Notice type is
 *  structurally identical). */
export type TaskWorkbenchDeliverDirtyAttention = {
  key: string
  fallback: string
  values: Record<string, string>
}

export function dirtyTreeFromStatus(
  worktreeId: string,
  status: GitStatusResult
): TaskWorkbenchDeliverDirtyTree | undefined {
  const modified = new Set<string>()
  const untracked = new Set<string>()
  for (const entry of status.entries) {
    ;(entry.area === 'untracked' ? untracked : modified).add(entry.path)
  }
  if (modified.size === 0 && untracked.size === 0) {
    return undefined
  }
  return {
    worktreeId,
    modified: modified.size,
    untracked: untracked.size,
    complete: status.didHitLimit !== true
  }
}

export function taskWorkbenchDeliverDirtyTreeAttention(
  dirtyTree: TaskWorkbenchDeliverDirtyTree
): TaskWorkbenchDeliverDirtyAttention {
  const values = {
    value0: String(dirtyTree.modified),
    value1: String(dirtyTree.untracked)
  }
  return dirtyTree.complete
    ? {
        key: 'auto.components.TaskWorkbenchDeliver.dirtyWorktree',
        fallback:
          'This workspace has uncommitted changes: {{value0}} modified, {{value1}} untracked.',
        values
      }
    : {
        key: 'auto.components.TaskWorkbenchDeliver.dirtyWorktreePartial',
        fallback:
          'This workspace has uncommitted changes (status read truncated): {{value0}} modified, {{value1}} untracked — the real count may be higher.',
        values
      }
}

/**
 * One read-only `git status` for the panel-open moment. The context resolution
 * mirrors `use-delete-worktree-status-hydration`: the worktree's own host
 * decides the runtime target, never the globally active one. Every failure —
 * unknown worktree, folder workspace, unreachable host, git error — resolves
 * to `undefined` so the panel simply offers no commit authorization.
 */
export async function readTaskWorkbenchDeliverDirtyTree(
  worktreeId: string
): Promise<TaskWorkbenchDeliverDirtyTree | undefined> {
  try {
    const state = useAppStore.getState()
    const worktree = findWorktreeById(state.worktreesByRepo, worktreeId)
    if (!worktree) {
      return undefined
    }
    const repo = state.repos.find((candidate) => candidate.id === worktree.repoId)
    if (repo && isFolderRepo(repo)) {
      return undefined
    }
    const owner = worktree.hostId
      ? findRepoForHost(state.repos, worktree.repoId, { hostId: worktree.hostId })
      : undefined
    const parsedHost = parseExecutionHostId(worktree.hostId)
    const runtimeSettings = worktree.hostId
      ? state.settings
        ? {
            ...state.settings,
            activeRuntimeEnvironmentId:
              parsedHost?.kind === 'runtime' ? parsedHost.environmentId : null
          }
        : {
            activeRuntimeEnvironmentId:
              parsedHost?.kind === 'runtime' ? parsedHost.environmentId : null
          }
      : getSettingsForWorktreeRuntimeOwner(
          {
            repos: state.repos,
            settings: state.settings,
            worktreesByRepo: state.worktreesByRepo
          },
          worktree.id
        )
    const status = await getRuntimeGitStatus(
      {
        settings: runtimeSettings,
        worktreeId: worktree.id,
        worktreePath: worktree.path,
        connectionId: worktree.hostId
          ? (owner?.connectionId ?? undefined)
          : (getConnectionId(worktree.id) ?? undefined)
      },
      { admissionTier: 'background', includeLineStats: false }
    )
    // Echo the queried selector, not `worktree.id`: callers match the answer
    // against the id they asked about, which may be host-qualified.
    return dirtyTreeFromStatus(worktreeId, status)
  } catch {
    return undefined
  }
}
