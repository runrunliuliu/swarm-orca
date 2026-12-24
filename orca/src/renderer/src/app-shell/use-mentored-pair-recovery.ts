import { useEffect } from 'react'
import { useAppStore } from '@/store'
import { readSavedMentoredPairs } from '@/lib/mentor-pair-persistence'
import { recoverMentoredPair } from '@/lib/mentor-pair-recovery'
import { forEachWithConcurrency } from '../../../shared/map-with-concurrency'

export function useMentoredPairRecovery(): void {
  const ready = useAppStore((state) => state.terminalStartupRestorationReady)
  const activeWorktreeId = useAppStore((state) => state.activeWorktreeId)
  const activeHostId = useAppStore((state) => state.activeWorkspaceExecutionHostId)
  const worktrees = useAppStore((state) => state.worktreesByRepo)
  const detectedWorktrees = useAppStore((state) => state.detectedWorktreesByRepo)
  const folders = useAppStore((state) => state.folderWorkspaces)
  const sshConnections = useAppStore((state) => state.sshConnectionStates)
  const runtimeStatuses = useAppStore((state) => state.runtimeStatusByEnvironmentId)

  useEffect(() => {
    if (ready) {
      void forEachWithConcurrency(readSavedMentoredPairs(), 4, async ({ worktreeId }) => {
        await recoverMentoredPair(worktreeId)
      })
    }
  }, [
    ready,
    activeWorktreeId,
    activeHostId,
    worktrees,
    detectedWorktrees,
    folders,
    sshConnections,
    runtimeStatuses
  ])
}
