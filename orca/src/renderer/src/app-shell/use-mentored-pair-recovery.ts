import { useEffect } from 'react'
import { useAppStore } from '@/store'
import { recoverMentoredPairs } from '@/lib/mentor-pair-recovery'

export function useMentoredPairRecovery(): void {
  const ready = useAppStore((state) => state.terminalStartupRestorationReady)
  const activeWorktreeId = useAppStore((state) => state.activeWorktreeId)
  const activeHostId = useAppStore((state) => state.activeWorkspaceExecutionHostId)
  const worktrees = useAppStore((state) => state.worktreesByRepo)
  const detectedWorktrees = useAppStore((state) => state.detectedWorktreesByRepo)
  const folders = useAppStore((state) => state.folderWorkspaces)
  const sshConnections = useAppStore((state) => state.sshConnectionStates)
  const runtimeStatuses = useAppStore((state) => state.runtimeStatusByEnvironmentId)
  const runtimeEnvironments = useAppStore((state) => state.runtimeEnvironments)

  useEffect(() => {
    if (ready) {
      // The runtime mentored_pairs rows are authoritative (#599): the sweep
      // discovers pairs no localStorage entry knows about (auto-evolve launches)
      // and refreshes cached records when a row's stamp changed.
      void recoverMentoredPairs()
    }
  }, [
    ready,
    activeWorktreeId,
    activeHostId,
    worktrees,
    detectedWorktrees,
    folders,
    sshConnections,
    runtimeStatuses,
    runtimeEnvironments
  ])
}
