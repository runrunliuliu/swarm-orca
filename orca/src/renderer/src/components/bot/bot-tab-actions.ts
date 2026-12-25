import { BOT_WORKTREE_ID } from '../../../../shared/constants'
import type { TerminalTab } from '../../../../shared/terminal-tab-types'
import type { AppState } from '@/store/types'
import { useAppStore } from '@/store'
import { launchAgentInNewTab } from '@/lib/launch-agent-in-new-tab'
import { focusTerminalTabSurface } from '@/lib/focus-terminal-tab-surface'
import { loadBotWorkspaceDirectories, resolveBotExecutionDirectory } from '@/lib/bot-workspace-directories'
import { getLocalAgentPreflightContext, localPreflightContextKey } from '@/lib/local-preflight-context'
import { collectTabPtyIds } from '../terminal/running-terminal-close-guard'
import { closeTerminalTab } from '../terminal/terminal-tab-actions'
import { resolveBotLaunchTarget } from './bot-launch-target'

export const EMPTY_BOT_TABS: TerminalTab[] = []

export function selectBotTabs(state: Pick<AppState, 'tabsByWorktree'>): TerminalTab[] {
  return state.tabsByWorktree[BOT_WORKTREE_ID] ?? EMPTY_BOT_TABS
}

export function resolveBotActiveTabId(
  state: Pick<AppState, 'tabsByWorktree' | 'activeTabIdByWorktree' | 'groupsByWorktree' | 'activeGroupIdByWorktree' | 'unifiedTabsByWorktree'>
): string | null {
  const tabs = selectBotTabs(state)
  if (tabs.length === 0) {
    return null
  }
  const remembered = state.activeTabIdByWorktree[BOT_WORKTREE_ID]
  if (remembered && tabs.some((tab) => tab.id === remembered)) {
    return remembered
  }
  const activeGroupId = state.activeGroupIdByWorktree[BOT_WORKTREE_ID]
  const group = (state.groupsByWorktree[BOT_WORKTREE_ID] ?? []).find(
    (candidate) => candidate.id === activeGroupId
  )
  const activeUnified = group?.activeTabId
    ? (state.unifiedTabsByWorktree[BOT_WORKTREE_ID] ?? []).find((tab) => tab.id === group.activeTabId)
    : undefined
  if (
    activeUnified?.contentType === 'terminal' &&
    tabs.some((tab) => tab.id === activeUnified.entityId)
  ) {
    return activeUnified.entityId
  }
  return tabs[0]?.id ?? null
}

export function isBotTabRunning(state: AppState, tabId: string): boolean {
  return (
    collectTabPtyIds(state, tabId).length > 0 ||
    state.pendingStartupByTabId[tabId] !== undefined
  )
}

export function activateBotTab(tabId: string): void {
  const state = useAppStore.getState()
  if (!(state.tabsByWorktree[BOT_WORKTREE_ID] ?? []).some((tab) => tab.id === tabId)) {
    return
  }
  state.setActiveTab(tabId)
  state.setActiveTabType('terminal', BOT_WORKTREE_ID)
  const unified = (state.unifiedTabsByWorktree[BOT_WORKTREE_ID] ?? []).find(
    (tab) => tab.contentType === 'terminal' && tab.entityId === tabId
  )
  if (unified) {
    const current = useAppStore.getState()
    current.focusGroup(BOT_WORKTREE_ID, unified.groupId)
    current.activateTab(unified.id, { worktreeId: BOT_WORKTREE_ID })
  }
  focusTerminalTabSurface(tabId)
}

export function closeBotTabNow(tabId: string): void {
  closeTerminalTab(tabId, { skipRunningProcessConfirm: true })
}

export function switchBotTab(direction: number): boolean {
  const state = useAppStore.getState()
  const tabs = selectBotTabs(state)
  if (tabs.length <= 1) {
    return false
  }
  const activeId = resolveBotActiveTabId(state) ?? tabs[0].id
  const currentIndex = tabs.findIndex((tab) => tab.id === activeId)
  const normalized = currentIndex === -1 ? (direction > 0 ? -1 : 0) : currentIndex
  const next = tabs[(normalized + direction + tabs.length) % tabs.length]
  activateBotTab(next.id)
  return true
}

export async function createBotTab(): Promise<TerminalTab | null> {
  const before = useAppStore.getState()
  const directories = await loadBotWorkspaceDirectories(before.settings?.botCwd)
  const state = useAppStore.getState()
  const cwd = resolveBotExecutionDirectory(directories)
  const groupId = state.ensureWorktreeRootGroup(BOT_WORKTREE_ID)
  const preflightContext = getLocalAgentPreflightContext(
    state,
    undefined,
    undefined,
    BOT_WORKTREE_ID
  )
  const contextKey = localPreflightContextKey(preflightContext)
  const detected =
    state.localDetectedAgentIdsByContext?.[contextKey] ?? state.detectedAgentIds ?? []
  const target = resolveBotLaunchTarget({
    defaultTuiAgent: state.settings?.defaultTuiAgent,
    detectedAgents: detected,
    disabledTuiAgents: state.settings?.disabledTuiAgents
  })
  if (target.kind === 'agent') {
    const result = launchAgentInNewTab({
      agent: target.agent,
      worktreeId: BOT_WORKTREE_ID,
      groupId,
      initialCwd: cwd,
      launchSource: 'shortcut'
    })
    if (result?.surface.kind === 'local-terminal') {
      const tabId = result.surface.tabId
      activateBotTab(tabId)
      return (
        useAppStore.getState().tabsByWorktree[BOT_WORKTREE_ID]?.find((tab) => tab.id === tabId) ??
        null
      )
    }
  }
  const tab = useAppStore.getState().createTab(
    BOT_WORKTREE_ID,
    groupId,
    undefined,
    cwd ? { startupCwd: cwd } : undefined
  )
  activateBotTab(tab.id)
  return tab
}
