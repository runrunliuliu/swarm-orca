import { callRuntimeRpc } from '@/runtime/runtime-rpc-client'
import { useAppStore } from '@/store'
import { runtimeTargetForWorktree } from '@/lib/mentor-pair-runtime'
import type { MentoredPairRecord } from '@/lib/mentor-pair-state'
import { trackMentoredPair } from './mentor-pair-telemetry'

export async function notifyWorkerMentoredReenabled(
  record: MentoredPairRecord,
  runId: string,
  workerHandle: string,
  mentorHandle: string,
  action: 'reenable' | 'retry' = 'reenable'
): Promise<void> {
  try {
    const target =
      record.runtimeTarget ?? runtimeTargetForWorktree(useAppStore.getState(), record.worktreeId)
    await callRuntimeRpc(
      target,
      'orchestration.send',
      {
        to: workerHandle,
        from: mentorHandle,
        type: 'status',
        subject: 'Mentor re-enabled',
        body: `A read-only Mentor was re-enabled on this workspace (Run ${runId}, Mentor handle ${mentorHandle}). Resume Mentor-mode checkpoints using this new Run and handle.`,
        run: runId
      },
      { timeoutMs: 10_000 }
    )
  } catch {
    trackMentoredPair(record, action, 'active', 'worker-notification')
  }
}
