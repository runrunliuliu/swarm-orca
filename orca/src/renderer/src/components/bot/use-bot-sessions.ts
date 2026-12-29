import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { BOT_WORKTREE_ID } from '../../../../shared/constants'
import { useAppStore } from '@/store'
import {
  activateBotTab,
  closeBotTabNow,
  createBotTab,
  EMPTY_BOT_TABS,
  isBotTabRunning,
  resolveBotActiveTabId,
  restartBotTab,
  switchBotTab
} from './bot-tab-actions'
import type { BotSessionRestartResult } from './bot-session-restart'
import type { BotUnavailableTarget } from './bot-launch-target'
import { describeBotTabLifecycle, type BotTabLifecycle } from './bot-tab-lifecycle'

/** A fresh object is stored per episode so UIs can key dismissal on identity. */
export type BotSessionLaunchNotice = BotUnavailableTarget | { kind: 'restart-failed' }

export function useBotSessions(isActive: boolean) {
  const tabs = useAppStore((state) => state.tabsByWorktree[BOT_WORKTREE_ID] ?? EMPTY_BOT_TABS)
  const activeTabId = useAppStore(resolveBotActiveTabId)
  const ptyIdsByTabId = useAppStore((state) => state.ptyIdsByTabId)
  const terminalLayoutsByTabId = useAppStore((state) => state.terminalLayoutsByTabId)
  const pendingStartupByTabId = useAppStore((state) => state.pendingStartupByTabId)
  const agentStatusByPaneKey = useAppStore((state) => state.agentStatusByPaneKey)
  const unreadAgentCompletionPanes = useAppStore((state) => state.unreadAgentCompletionPanes)
  const agentStatusEpoch = useAppStore((state) => state.agentStatusEpoch)
  const runtimePaneTitlesByTabId = useAppStore((state) => state.runtimePaneTitlesByTabId)
  const [pendingCloseTabId, setPendingCloseTabId] = useState<string | null>(null)
  const [pendingRestartTabId, setPendingRestartTabId] = useState<string | null>(null)
  const [restartingTabId, setRestartingTabId] = useState<string | null>(null)
  const [launchNotice, setLaunchNotice] = useState<BotSessionLaunchNotice | null>(null)
  const autoCreatedRef = useRef(false)
  const restartInFlightRef = useRef(false)

  const createTab = useCallback(async () => {
    setLaunchNotice(null)
    const result = await createBotTab()
    if (result.status === 'unavailable') {
      setLaunchNotice(result.target)
    }
  }, [])

  useEffect(() => {
    if (!isActive) {
      autoCreatedRef.current = false
      return
    }
    if (tabs.length > 0) {
      autoCreatedRef.current = true
      return
    }
    if (autoCreatedRef.current) {
      return
    }
    autoCreatedRef.current = true
    void createTab()
  }, [isActive, tabs.length, createTab])

  useEffect(() => {
    if (pendingCloseTabId && !tabs.some((tab) => tab.id === pendingCloseTabId)) {
      setPendingCloseTabId(null)
    }
    if (pendingRestartTabId && !tabs.some((tab) => tab.id === pendingRestartTabId)) {
      setPendingRestartTabId(null)
    }
  }, [pendingCloseTabId, pendingRestartTabId, tabs])

  const activateTab = useCallback((tabId: string) => {
    activateBotTab(tabId)
  }, [])

  const requestClose = useCallback((tabId: string) => {
    if (isBotTabRunning(useAppStore.getState(), tabId)) {
      setPendingCloseTabId(tabId)
      return
    }
    closeBotTabNow(tabId)
  }, [])

  const confirmClose = useCallback((tabId: string) => {
    setPendingCloseTabId(null)
    closeBotTabNow(tabId)
  }, [])

  const cancelClose = useCallback(() => {
    setPendingCloseTabId(null)
  }, [])

  const runRestart = useCallback(async (tabId: string) => {
    if (restartInFlightRef.current) {
      return
    }
    restartInFlightRef.current = true
    setRestartingTabId(tabId)
    setLaunchNotice(null)
    try {
      const result: BotSessionRestartResult = await restartBotTab(tabId)
      if (result.status === 'unavailable') {
        setLaunchNotice(result.target)
      } else if (result.status === 'failed') {
        setLaunchNotice({ kind: 'restart-failed' })
      }
    } catch {
      setLaunchNotice({ kind: 'restart-failed' })
    } finally {
      restartInFlightRef.current = false
      setRestartingTabId(null)
    }
  }, [])

  const requestRestart = useCallback(
    (tabId: string) => {
      if (isBotTabRunning(useAppStore.getState(), tabId)) {
        setPendingRestartTabId(tabId)
        return
      }
      void runRestart(tabId)
    },
    [runRestart]
  )

  const confirmRestart = useCallback(
    (tabId: string) => {
      setPendingRestartTabId(null)
      void runRestart(tabId)
    },
    [runRestart]
  )

  const cancelRestart = useCallback(() => {
    setPendingRestartTabId(null)
  }, [])

  const lifecycleByTabId = useMemo(() => {
    const state = {
      ptyIdsByTabId,
      terminalLayoutsByTabId,
      pendingStartupByTabId,
      agentStatusByPaneKey,
      agentStatusEpoch,
      unreadAgentCompletionPanes,
      runtimePaneTitlesByTabId
    }
    const result: Record<string, BotTabLifecycle> = {}
    for (const tab of tabs) {
      result[tab.id] = describeBotTabLifecycle({ tab, state, viewMounted: isActive })
    }
    return result
  }, [
    agentStatusByPaneKey,
    agentStatusEpoch,
    isActive,
    pendingStartupByTabId,
    ptyIdsByTabId,
    runtimePaneTitlesByTabId,
    tabs,
    terminalLayoutsByTabId,
    unreadAgentCompletionPanes
  ])

  return {
    tabs,
    activeTabId,
    lifecycleByTabId,
    pendingCloseTabId,
    pendingRestartTabId,
    restartingTabId,
    launchNotice,
    createTab,
    activateTab,
    switchTab: switchBotTab,
    requestClose,
    confirmClose,
    cancelClose,
    requestRestart,
    confirmRestart,
    cancelRestart
  }
}
