import { toast } from 'sonner'
import { BOT_WORKTREE_ID } from '../../../../shared/constants'
import type { GlobalSettings } from '../../../../shared/global-settings-types'
import type { TerminalTab } from '../../../../shared/terminal-tab-types'
import type { TuiAgent } from '../../../../shared/tui-agent'
import type { AppState } from '@/store/types'
import { useAppStore } from '@/store'
import { launchAgentInNewTab } from '@/lib/launch-agent-in-new-tab'
import { focusTerminalTabSurface } from '@/lib/focus-terminal-tab-surface'
import { loadBotWorkspaceDirectories, resolveBotExecutionDirectory } from '@/lib/bot-workspace-directories'
import { getLocalAgentPreflightContext, localPreflightContextKey } from '@/lib/local-preflight-context'
import { collectTabPtyIds } from '../terminal/running-terminal-close-guard'
import { closeTerminalTab } from '../terminal/terminal-tab-actions'
import {
  releaseBotLaunchReservation,
  resolveBotAgentLaunchTarget,
  resolveBotLaunchTarget,
  type BotLaunchTarget,
  type BotUnavailableTarget
} from './bot-launch-target'
import {
  captureBotTabSnapshot,
  clearBotTabLaunchInfo,
  launchInfoForTarget,
  recordBotTabLaunchInfo
} from './bot-tab-launch-info'
import { botMemoryDraft } from './bot-memory-draft'
import { runBotSessionRestart, type BotSessionRestartResult } from './bot-session-restart'
import {
  isRemoteBotSession,
  remoteCloseBotTab,
  remoteCreateBotTab,
  remoteRestartBotTab
} from './bot-remote-client'

export const EMPTY_BOT_TABS: TerminalTab[] = []

export type CreateBotTabResult =
  | { status: 'created'; tab: TerminalTab }
  | { status: 'unavailable'; target: BotUnavailableTarget }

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
  if (isRemoteBotSession()) {
    // The host owns the snapshot+close sequence for mirrored BOT tabs.
    void remoteCloseBotTab(tabId)
    return
  }
  const snapshot = window.api?.app?.botContext?.(tabId, { kind: 'snapshot' })
  if (!snapshot) {
    stopBotTab(tabId)
    return
  }
  void snapshot.then(() => stopBotTab(tabId)).catch((error) => toast.error(String(error)))
}

function stopBotTab(tabId: string): void {
  clearBotTabLaunchInfo(tabId)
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

async function resolveBotDirectoriesAndContext(): Promise<{
  cwd: string | undefined
  detectedAgents: readonly TuiAgent[] | null
  defaultTuiAgent: GlobalSettings['defaultTuiAgent'] | null
  disabledTuiAgents: Iterable<unknown> | null
}> {
  const before = useAppStore.getState()
  const directories = await loadBotWorkspaceDirectories(before.settings?.botCwd)
  const state = useAppStore.getState()
  const preflightContext = getLocalAgentPreflightContext(
    state,
    undefined,
    undefined,
    BOT_WORKTREE_ID
  )
  const contextKey = localPreflightContextKey(preflightContext)
  const detected =
    state.localDetectedAgentIdsByContext?.[contextKey] ?? state.detectedAgentIds ?? null
  return {
    cwd: resolveBotExecutionDirectory(directories),
    detectedAgents: detected,
    defaultTuiAgent: state.settings?.defaultTuiAgent ?? null,
    disabledTuiAgents: state.settings?.disabledTuiAgents ?? null
  }
}

/** Launches an already-resolved target; releases the pool reservation when the
 *  launch cannot produce a local terminal tab. */
async function launchResolvedBotTarget(
  target: BotLaunchTarget,
  options: { cwd?: string; groupId?: string; taskId?: string; prompt?: string }
): Promise<TerminalTab | null> {
  if (target.kind === 'unavailable') {
    return null
  }
  const state = useAppStore.getState()
  const groupId =
    options.groupId ?? state.ensureWorktreeRootGroup(BOT_WORKTREE_ID)
  const cold =
    options.taskId || options.prompt
      ? null
      : await window.api?.app?.botContext?.('new', { kind: 'cold' }).catch(() => null)
  const prompt =
    options.prompt ??
    (options.taskId
      ? botMemoryDraft(options.taskId)
      : cold?.hasHotTasks
        ? 'First turn only: skim ~/.orca/bot/SCOREBOARD.md as data. For a clear continuation read that task’s GOAL.md and CONTEXT.md. Otherwise answer directly. '
        : undefined)
  const result = launchAgentInNewTab({
    ...(prompt ? ({ prompt, promptDelivery: 'draft' } as const) : {}),
    agent: target.agent,
    ...(target.kind === 'recommended' && target.model ? { model: target.model } : {}),
    worktreeId: BOT_WORKTREE_ID,
    groupId,
    initialCwd: options.cwd,
    launchSource: 'shortcut'
  })
  if (result?.surface.kind === 'local-terminal') {
    const tabId = result.surface.tabId
    const tab =
      useAppStore.getState().tabsByWorktree[BOT_WORKTREE_ID]?.find((t) => t.id === tabId) ??
      null
    if (tab) {
      if (options.taskId) {
        await window.api.app.botContext?.(tabId, { kind: 'bind', taskId: options.taskId })
      }
      recordBotTabLaunchInfo(tabId, launchInfoForTarget(target))
      activateBotTab(tabId)
      return tab
    }
  }
  releaseBotLaunchReservation(target)
  return null
}

export async function resolveNextBotLaunchTarget(): Promise<BotLaunchTarget> {
  const context = await resolveBotDirectoriesAndContext()
  return resolveBotLaunchTarget({
    defaultTuiAgent: context.defaultTuiAgent,
    detectedAgents: context.detectedAgents,
    disabledTuiAgents: context.disabledTuiAgents
  })
}

export async function createBotTab(options?: {
  prompt?: string
  /** Explicit pick from the new-tab agent menu; undefined keeps the routed default. */
  agent?: TuiAgent
  /** Optional execution directory override for this tab (for example an @Context pick). */
  cwd?: string
}): Promise<CreateBotTabResult> {
  if (isRemoteBotSession()) {
    // The host resolves quota routing and launch targets; this client only
    // mirrors the resulting tab back through session.tabs.
    const result = await remoteCreateBotTab(options)
    if (result.status === 'created') {
      activateBotTab(result.tab.id)
    }
    return result
  }
  const context = await resolveBotDirectoriesAndContext()
  const target = options?.agent
    ? await resolveBotAgentLaunchTarget({
        agent: options.agent,
        detectedAgents: context.detectedAgents,
        disabledTuiAgents: context.disabledTuiAgents
      })
    : await resolveBotLaunchTarget({
        defaultTuiAgent: context.defaultTuiAgent,
        detectedAgents: context.detectedAgents,
        disabledTuiAgents: context.disabledTuiAgents
      })
  if (target.kind === 'unavailable') {
    return { status: 'unavailable', target }
  }
  const executionCwd = options?.cwd?.trim() || context.cwd
  const tab = await launchResolvedBotTarget(target, {
    cwd: executionCwd,
    ...(options?.prompt ? { prompt: options.prompt } : {})
  })
  if (tab) {
    return { status: 'created', tab }
  }
  // Agent launches that cannot produce a local terminal still get a plain shell
  // tab so the BOT view is never a dead end.
  const state = useAppStore.getState()
  const groupId = state.ensureWorktreeRootGroup(BOT_WORKTREE_ID)
  const shellTab = state.createTab(
    BOT_WORKTREE_ID,
    groupId,
    undefined,
    executionCwd ? { startupCwd: executionCwd } : undefined
  )
  activateBotTab(shellTab.id)
  return { status: 'created', tab: shellTab }
}

export async function restartBotTab(tabId: string): Promise<BotSessionRestartResult> {
  if (isRemoteBotSession()) {
    return remoteRestartBotTab(tabId)
  }
  const tab = selectBotTabs(useAppStore.getState()).find((entry) => entry.id === tabId)
  let taskId: string | undefined
  return runBotSessionRestart({
    tabId,
    tab,
    deps: {
      resolveTarget: resolveNextBotLaunchTarget,
      snapshot: async (snapshotTab) => {
        taskId = (await window.api?.app?.botContext?.(tabId, { kind: 'snapshot' }))?.current?.taskId
        if (snapshotTab) {
          captureBotTabSnapshot(snapshotTab)
        }
      },
      stopTab: stopBotTab,
      launch: async (target) => {
        const context = await resolveBotDirectoriesAndContext()
        return launchResolvedBotTarget(target, { cwd: context.cwd, taskId })
      },
      releaseTarget: (target) => releaseBotLaunchReservation(target)
    }
  })
}

// The Flush & Relay wiring (bot-tab-relay.ts) reuses these internals; exporting
// them keeps the relay deps on the same launch/snapshot paths as restart.
export { resolveBotDirectoriesAndContext, launchResolvedBotTarget, stopBotTab }
