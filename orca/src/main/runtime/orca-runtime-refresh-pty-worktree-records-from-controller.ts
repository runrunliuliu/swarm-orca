// @ts-nocheck -- mechanically split from OrcaRuntimeService; behavior is covered by AST equivalence and characterization tests.
import { OrcaRuntimeWithRecordPtyWorktree } from './orca-runtime-record-pty-worktree'
import type { ResolvedWorktree } from './runtime-worktree-path-identity'
import { LOCAL_EXECUTION_HOST_ID, type ExecutionHostId } from '../../shared/execution-host'

export class OrcaRuntimeWithRefreshPtyWorktreeRecordsFromController extends OrcaRuntimeWithRecordPtyWorktree {
  /** Records that a full-scope local inventory answered; a worktree-scoped or
   *  remote refresh cannot vouch for panes it never visited (#312). Both an
   *  aggregate (undefined) and a local-only (null) full inventory cover every
   *  local workspace. */
  protected noteCompletedLocalControllerInventory(
    targetWorktreeId: string | null,
    connectionId: string | null | undefined,
    queriedHostIds: ReadonlySet<ExecutionHostId>
  ): void {
    if (
      targetWorktreeId === null &&
      (connectionId === undefined || connectionId === null) &&
      queriedHostIds.has(LOCAL_EXECUTION_HOST_ID)
    ) {
      this.localControllerInventoryCompleted = true
    }
  }

  /** Synchronizes PTY tracking records with running daemon sessions, querying their foreground agent states. */
  protected async refreshPtyWorktreeRecordsFromController(
    resolvedWorktrees: ResolvedWorktree[],
    targetWorktreeId: string | null = null,
    deadline?: number
  ): Promise<Set<string> | null> {
    const inventory = await this.refreshPtyWorktreeRecordsWithControllerInventory(
      resolvedWorktrees,
      targetWorktreeId,
      deadline
    )
    return inventory ? new Set(inventory.livePtyIds) : null
  }
}
