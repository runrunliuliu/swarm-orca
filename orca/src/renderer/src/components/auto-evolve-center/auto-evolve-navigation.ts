import { useAppStore } from '@/store'
import { focusTerminalTabSurface } from '@/lib/focus-terminal-tab-surface'
import type {
  AutoEvolveReturnLocation,
  AutoEvolveTaskPageNavigation
} from '@/store/slices/ui/ui-slice-contract-core'
import type { DecisionGroup } from './auto-evolve-center-model'
import { decisionGroupSignature } from './auto-evolve-sidebar-attention'

function findWorktreeLabel(worktreeId: string | null): string | null {
  if (!worktreeId) {
    return null
  }
  const byRepo = useAppStore.getState().worktreesByRepo
  for (const list of Object.values(byRepo ?? {})) {
    const match = list.find((item) => item.id === worktreeId)
    if (match) {
      return match.displayName || match.branch || null
    }
  }
  return null
}

/** Captures the caller's active view and terminal split pane without mutating workspace selection. */
export function captureAutoEvolveReturnLocation(): AutoEvolveReturnLocation {
  const state = useAppStore.getState()
  const view =
    state.activeView === 'tasks' ? state.previousViewBeforeTasks : state.activeView
  const worktreeId = state.activeWorktreeId ?? null
  const tabType = state.activeTabType
  const terminalTabId =
    worktreeId && tabType === 'terminal'
      ? (state.activeTabIdByWorktree?.[worktreeId] ?? state.activeTabId ?? null)
      : null
  const terminalLeafId = terminalTabId
    ? (state.terminalLayoutsByTabId?.[terminalTabId]?.activeLeafId ?? null)
    : null
  return {
    view,
    worktreeId,
    tabType,
    terminalTabId,
    terminalLeafId,
    label: findWorktreeLabel(worktreeId)
  }
}

/** Navigates into Tasks → Auto Evolve without switching the active worktree. */
export function navigateToAutoEvolveCenter(
  target: Omit<AutoEvolveTaskPageNavigation, 'returnLocation'> & {
    group?: DecisionGroup
    returnLocation?: AutoEvolveReturnLocation
  }
): void {
  const returnLocation = target.returnLocation ?? captureAutoEvolveReturnLocation()
  const navigation: AutoEvolveTaskPageNavigation = {
    view: target.view,
    decisionKey: target.group?.key ?? target.decisionKey,
    decisionSignature: target.group
      ? decisionGroupSignature(target.group)
      : target.decisionSignature,
    decisionQuestion: target.group?.decision.question ?? target.decisionQuestion,
    openEvidence: target.openEvidence,
    returnLocation
  }
  useAppStore.getState().openTaskPage({ autoEvolveNavigation: navigation })
}

/** Restores the original view and terminal split-pane focus captured before entering Auto Evolve. */
export function returnToAutoEvolveOrigin(location: AutoEvolveReturnLocation): void {
  const state = useAppStore.getState()
  if (typeof state.closeTaskPage === 'function') {
    state.closeTaskPage()
  } else {
    state.setActiveView(location.view)
  }
  if (location.view === 'terminal' && location.tabType === 'terminal' && location.terminalTabId) {
    focusTerminalTabSurface(location.terminalTabId, location.terminalLeafId)
  }
}
