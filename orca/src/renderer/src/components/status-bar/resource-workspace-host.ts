import { parseExecutionHostId } from '../../../../shared/execution-host'
import { parseWorkspaceKey } from '../../../../shared/workspace-scope'
import type { Worktree } from '../../../../shared/worktree/types'
import type { MergeContext } from './resource-usage-merge-types'

/** Folder catalog row for host/name attribution; a duplicated id cannot choose a host, so it yields nothing. */
export function resolveResourceFolderWorkspace(
  ctx: MergeContext,
  worktreeId: string
): Worktree | undefined {
  if (
    parseWorkspaceKey(worktreeId)?.type !== 'folder' ||
    ctx.ambiguousWorktreeIds?.has(worktreeId)
  ) {
    return undefined
  }
  return ctx.worktreeById?.get(worktreeId)
}

/**
 * Whether the catalog row is archived. `isArchived` is workspace metadata: neither the PTY daemon
 * nor the memory collector reports it, which is why a delivered workspace kept showing up as
 * active work while its agent TUI stayed resident (#208). An unknown row is not archived — a cold
 * or partial catalog must never hide a live row from the active list.
 *
 * Why ambiguous ids are not archived either: two catalogs can publish the same worktree id (same
 * path on two hosts), and the release action acts on the id alone. Letting one duplicated row's
 * `isArchived` decide would classify a live workspace as finished work and offer to stop its
 * sessions — the same fail-closed rule `resolveResourceFolderWorkspace` already applies.
 */
export function resolveResourceWorkspaceArchived(ctx: MergeContext, worktreeId: string): boolean {
  if (ctx.ambiguousWorktreeIds?.has(worktreeId)) {
    return false
  }
  return ctx.worktreeById?.get(worktreeId)?.isArchived === true
}

export function resolveResourceWorkspaceHost(
  ctx: MergeContext,
  worktreeId: string,
  repoId: string
): { isRemote: boolean; isRuntimeScoped: boolean } {
  const folder = resolveResourceFolderWorkspace(ctx, worktreeId)
  const host = folder ? parseExecutionHostId(folder.hostId ?? 'local') : null
  return {
    // Folder siblings may execute on different hosts within the same project group.
    isRemote: host ? host.kind === 'ssh' : ctx.repoConnectionIdById.get(repoId) != null,
    isRuntimeScoped: host ? host.kind === 'runtime' : ctx.repoRuntimeScopedById.get(repoId) === true
  }
}
