// Mirrors BOT_WORKTREE_ID in src/shared/constants.ts — the host BOT workspace's
// synthetic id (no backing repo/worktree; sessions are host-owned agent tabs).
export const BOT_WORKSPACE_WORKTREE_ID = '__orca_bot__'

export const BOT_WORKSPACE_TITLE = 'Deep Agent BOT'

export function isBotWorkspaceWorktreeId(worktreeId: string | null | undefined): boolean {
  return worktreeId === BOT_WORKSPACE_WORKTREE_ID
}

// Route target for the Home BOT card; the ?name param seeds the session screen
// title before tabs load.
export function botWorkspaceSessionPath(hostId: string | undefined): string {
  return `/h/${hostId}/session/${BOT_WORKSPACE_WORKTREE_ID}?name=${encodeURIComponent(BOT_WORKSPACE_TITLE)}`
}
