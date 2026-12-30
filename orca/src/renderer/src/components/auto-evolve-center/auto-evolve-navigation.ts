import { useAppStore } from '@/store'
import { activateTabAndFocusPane } from '@/lib/activate-tab-and-focus-pane'
import { focusTerminalTabSurface } from '@/lib/focus-terminal-tab-surface'
import { activateAndRevealWorktree } from '@/lib/worktree-activation'
import type {
  AutoEvolveReturnLocation,
  AutoEvolveNavigation
} from '@/store/slices/ui/ui-slice-contract-core'
import { parseRemoteRuntimePtyId } from '../../../../shared/remote-runtime-pty-id'
import { parseAppSshPtyId } from '../../../../shared/ssh-pty-id'
import { parsePaneKey } from '../../../../shared/stable-pane-id'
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
  if (state.activeView === 'auto-evolve' && state.autoEvolveNavigation.returnLocation) {
    return state.autoEvolveNavigation.returnLocation
  }
  const view =
    state.activeView === 'auto-evolve' ? state.previousViewBeforeAutoEvolve : state.activeView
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
    label: view === 'terminal' ? findWorktreeLabel(worktreeId) : null
  }
}

/** Navigates into Auto Evolve without switching the active worktree. */
export function navigateToAutoEvolveCenter(
  target: AutoEvolveNavigation & { group?: DecisionGroup }
): void {
  const returnLocation = target.returnLocation ?? captureAutoEvolveReturnLocation()
  const navigation: AutoEvolveNavigation = {
    view: target.view,
    goalsRepoId: target.goalsRepoId,
    decisionKey: target.group?.key ?? target.decisionKey,
    decisionSignature: target.group
      ? decisionGroupSignature(target.group)
      : target.decisionSignature,
    decisionQuestion: target.group?.decision.question ?? target.decisionQuestion,
    openEvidence: target.openEvidence,
    activityStop: target.activityStop,
    returnLocation
  }
  useAppStore.getState().openAutoEvolvePage(navigation)
}

/** Restores the original view and terminal split-pane focus captured before entering Auto Evolve. */
export function returnToAutoEvolveOrigin(location: AutoEvolveReturnLocation): void {
  const state = useAppStore.getState()
  state.closeAutoEvolvePage(location.view)
  if (location.view === 'terminal' && location.tabType === 'terminal' && location.terminalTabId) {
    focusTerminalTabSurface(location.terminalTabId, location.terminalLeafId)
  }
}

function matchesTerminalHandle(candidate: string | null | undefined, handle: string): boolean {
  if (!candidate) {
    return false
  }
  if (candidate === handle) {
    return true
  }
  if (parseRemoteRuntimePtyId(candidate)?.handle === handle) {
    return true
  }
  if (parseAppSshPtyId(candidate)?.relayPtyId === handle) {
    return true
  }
  return false
}

export type TerminalHandleTarget = {
  tabId: string
  leafId: string | null
}

/** Resolves a runtime `terminalHandle` inside `worktreeId` to its terminal tab and split pane. */
export function findTerminalTargetByHandle(
  worktreeId: string,
  terminalHandle: string
): TerminalHandleTarget | null {
  const handle = terminalHandle.trim()
  if (!handle) {
    return null
  }
  const state = useAppStore.getState()
  const tabs = state.tabsByWorktree?.[worktreeId] ?? []
  const tabIds = new Set(tabs.map((tab) => tab.id))

  for (const [paneKey, entry] of Object.entries(state.agentStatusByPaneKey ?? {})) {
    if (entry?.worktreeId !== worktreeId || !matchesTerminalHandle(entry.terminalHandle, handle)) {
      continue
    }
    const parsed = parsePaneKey(paneKey)
    if (parsed && (tabIds.size === 0 || tabIds.has(parsed.tabId))) {
      return { tabId: parsed.tabId, leafId: parsed.leafId }
    }
  }

  for (const tab of tabs) {
    const layout = state.terminalLayoutsByTabId?.[tab.id]
    for (const [leafId, ptyId] of Object.entries(layout?.ptyIdsByLeafId ?? {})) {
      if (matchesTerminalHandle(ptyId, handle)) {
        return { tabId: tab.id, leafId }
      }
    }
  }

  for (const tab of tabs) {
    const ptyIds = state.ptyIdsByTabId?.[tab.id] ?? []
    if (
      matchesTerminalHandle(tab.ptyId, handle) ||
      ptyIds.some((ptyId) => matchesTerminalHandle(ptyId, handle))
    ) {
      return {
        tabId: tab.id,
        leafId: state.terminalLayoutsByTabId?.[tab.id]?.activeLeafId ?? null
      }
    }
  }

  return null
}

/** Activates the permission decision's worktree and focuses the pane matching `terminalHandle`.
 *  Does not use `revealTaskWorkbenchDeliverTab` (which only matches deliver-session marker tabs). */
export function openPermissionDecisionTerminal(
  worktreeId: string,
  terminalHandle?: string | null
): boolean {
  if (activateAndRevealWorktree(worktreeId) === false) {
    return false
  }
  if (terminalHandle) {
    const target = findTerminalTargetByHandle(worktreeId, terminalHandle)
    if (target) {
      activateTabAndFocusPane(target.tabId, target.leafId, { flashFocusedPane: true })
    }
  }
  return true
}
