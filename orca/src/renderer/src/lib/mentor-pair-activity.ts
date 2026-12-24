import { callRuntimeRpc } from '@/runtime/runtime-rpc-client'
import { useAppStore } from '@/store'
import { runtimeTargetForWorktree } from '@/lib/mentor-pair-launch'
import type { MentoredPairRecord } from '@/lib/mentor-pair-state'

/**
 * The collaboration bar's turn counter (issue #389). A "turn" is one mailbox
 * record on the pair's lightweight Run — the same `orchestration.check --all`
 * read the agents themselves use, so no protocol is extended and no message is
 * consumed: `all` returns the Run mailbox history without marking anything
 * read. The count is an upper bound on exchanges (notices included), which is
 * exactly what the >8-turn reminder needs — a gentle nudge, not an exact
 * protocol metric.
 *
 * Returns null when the pair cannot answer yet (no Run, no Worker handle, or
 * the check failed) — the bar then shows the status without a number rather
 * than a fabricated 0.
 */
export async function fetchMentoredPairTurnCount(
  worktreeId: string,
  record: MentoredPairRecord
): Promise<number | null> {
  if (!record.runId || !record.workerHandle) {
    return null
  }
  try {
    const state = useAppStore.getState()
    const target = record.runtimeTarget ?? runtimeTargetForWorktree(state, worktreeId)
    const result = await callRuntimeRpc<{ count?: unknown }>(
      target,
      'orchestration.check',
      { terminal: record.workerHandle, run: record.runId, all: true },
      { timeoutMs: 10_000 }
    )
    return typeof result.count === 'number' && Number.isFinite(result.count) ? result.count : null
  } catch (error) {
    console.warn('Mentored bar: turn count check failed', error)
    return null
  }
}
