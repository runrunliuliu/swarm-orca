import { callRuntimeRpc } from '@/runtime/runtime-rpc-client'
import { useAppStore } from '@/store'
import { translate } from '@/i18n/i18n'
import { runtimeTargetForWorktree } from '@/lib/mentor-pair-launch'
import type { MentoredPairRecord } from '@/lib/mentor-pair-state'
import type { MentoredPairAction } from './mentor-pair-telemetry'
import { trackMentoredPair } from './mentor-pair-telemetry'
import type { RuntimeTerminalClose } from '../../../shared/runtime-terminal-contracts'

export async function notifyWorkerViaMailbox(
  record: MentoredPairRecord,
  action: MentoredPairAction,
  subject: string,
  body: string
): Promise<void> {
  const { workerHandle, mentorHandle, runId } = record
  if (!workerHandle || !mentorHandle || !runId) {
    return
  }
  try {
    const state = useAppStore.getState()
    const target = record.runtimeTarget ?? runtimeTargetForWorktree(state, record.worktreeId)
    await callRuntimeRpc(
      target,
      'orchestration.send',
      {
        to: workerHandle,
        from: mentorHandle,
        type: 'status',
        subject,
        body,
        run: runId
      },
      { timeoutMs: 10_000 }
    )
  } catch {
    trackMentoredPair(record, action, record.status, 'worker-notification')
  }
}

/**
 * The lightweight Run was created with the Worker as its coordinator, so it
 * keeps answering `runCurrent` after the Mentor is gone. `orchestration.runUnbind`
 * is the narrow closeout: the runtime verifies the caller is that Run's current
 * coordinator, that the Run carries no Task/Dispatch work and no strict policy,
 * then clears the binding while keeping the Run row and its mailbox history.
 * Called only after the Mentor surface closed — a cancelled close must not
 * strand the Worker on a Run whose reviewer already left.
 */
export async function unbindMentoredRun(record: MentoredPairRecord): Promise<boolean> {
  const { workerHandle, runId, worktreeId } = record
  if (!workerHandle || !runId) {
    return true
  }
  try {
    const state = useAppStore.getState()
    const target = record.runtimeTarget ?? runtimeTargetForWorktree(state, worktreeId)
    await callRuntimeRpc(
      target,
      'orchestration.runUnbind',
      { run: runId, from: workerHandle },
      { timeoutMs: 10_000 }
    )
    return true
  } catch {
    return false
  }
}

/** `closeTerminalTab` is fire-and-forget with two outcomes: `onClosed` after
 * the close commits, `onCancel` when a guard refused (unroutable worktree,
 * rejected pin). `force` skips the pin prompt because releasing the Mentor is
 * itself the user's explicit decision; the running-process prompt stays
 * skipped for the same reason — the pane is an agent TUI being retired, not
 * user work being destroyed. */
function closeLocalMentorTab(mentorTabId: string): Promise<boolean> {
  return new Promise((resolve) => {
    void import('@/components/terminal/terminal-tab-actions')
      .then(({ closeTerminalTab }) => {
        closeTerminalTab(mentorTabId, {
          force: true,
          skipRunningProcessConfirm: true,
          reason: 'user',
          onClosed: () => resolve(true),
          onCancel: () => resolve(false)
        })
      })
      .catch(() => {
        resolve(false)
      })
  })
}

/**
 * Stop a local Mentor PTY while preserving its terminal tab and scrollback
 * (issue #552). Suppressing the PTY exit keeps `pty-exit-hibernate` from
 * closing the tab; moving the tab back into the Worker's group collapses any
 * side-by-side split and returns screen width.
 */
async function stopAndPreserveLocalMentorTab(record: MentoredPairRecord): Promise<boolean> {
  const { worktreeId, mentorTabId, workerTabId } = record
  if (!mentorTabId) {
    return true
  }
  const state = useAppStore.getState()
  const tabRow = (state.tabsByWorktree?.[worktreeId] ?? []).find((tab) => tab.id === mentorTabId)
  const ptyIds = new Set<string>([
    ...(state.ptyIdsByTabId?.[mentorTabId] ?? []),
    ...(tabRow?.ptyId ? [tabRow.ptyId] : []),
    ...(record.mentorPtyId ? [record.mentorPtyId] : [])
  ])
  const localPtyIds = [...ptyIds].filter((ptyId) => !ptyId.startsWith('remote:'))

  const ptyKill = globalThis.window?.api?.pty?.kill
  if (localPtyIds.length > 0 && ptyKill) {
    for (const ptyId of localPtyIds) {
      state.suppressPtyExit?.(ptyId)
      try {
        await ptyKill(ptyId, { keepHistory: true })
      } catch {
        state.consumeSuppressedPtyExit?.(ptyId)
        return false
      }
    }
  }

  const freshState = useAppStore.getState()
  const unifiedTabs = freshState.unifiedTabsByWorktree?.[worktreeId] ?? []
  const mentorUnified = unifiedTabs.find(
    (tab) => tab.id === mentorTabId || tab.entityId === mentorTabId
  )
  if (mentorUnified) {
    const workerUnified = workerTabId
      ? unifiedTabs.find((tab) => tab.id === workerTabId || tab.entityId === workerTabId)
      : undefined
    const targetGroupId = workerUnified
      ? workerUnified.groupId
      : (freshState.groupsByWorktree?.[worktreeId] ?? []).find(
          (group) => group.id !== mentorUnified.groupId
        )?.id
    if (targetGroupId && targetGroupId !== mentorUnified.groupId) {
      freshState.moveUnifiedTabToGroup?.(mentorUnified.id, targetGroupId, {
        activate: false,
        recordInteraction: false
      })
    }
  }

  freshState.setTabCustomTitle?.(
    mentorTabId,
    translate('auto.components.MentoredPairBar.stoppedMentorTabTitle', 'Mentor (stopped)'),
    { recordInteraction: false }
  )
  return true
}

async function stopRemoteMentorHandle(record: MentoredPairRecord): Promise<boolean> {
  const { worktreeId, mentorHandle } = record
  if (!mentorHandle) {
    return true
  }
  try {
    const state = useAppStore.getState()
    const target = record.runtimeTarget ?? runtimeTargetForWorktree(state, worktreeId)
    const { close } = await callRuntimeRpc<{ close: RuntimeTerminalClose }>(
      target,
      'terminal.close',
      { terminal: mentorHandle },
      { timeoutMs: 10_000 }
    )
    return close.handle === mentorHandle && !close.ptyStopVerdict && !close.pendingKillRecorded
  } catch {
    return false
  }
}

export async function closeMentorSurface(
  record: MentoredPairRecord,
  mode: 'destroy' | 'preserve-local' = 'destroy'
): Promise<boolean> {
  const { mentorTabId, mentorSurfaceRemote } = record
  if (mentorTabId && !mentorSurfaceRemote) {
    return mode === 'preserve-local'
      ? stopAndPreserveLocalMentorTab(record)
      : closeLocalMentorTab(mentorTabId)
  }
  if (record.mentorHandle) {
    return stopRemoteMentorHandle(record)
  }
  // No live Mentor surface was ever confirmed (mentor-failed before the pane
  // appeared): there is nothing left to close, which is a clean release.
  return true
}

