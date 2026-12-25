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
  switchBotTab
} from './bot-tab-actions'
import { describeBotTabLifecycle, type BotTabLifecycle } from './bot-tab-lifecycle'

export function useBotSessions(isActive: boolean) {
  const tabs = useAppStore((state) => state.tabsByWorktree[BOT_WORKTREE_ID] ?? EMPTY_BOT_TABS)
  const activeTabId = useAppStore(resolveBotActiveTabId)
  const ptyIdsByTabId = useAppStore((state) => state.ptyIdsByTabId)
  const terminalLayoutsByTabId = useAppStore((state) => state.terminalLayoutsByTabId)
  const pendingStartupByTabId = useAppStore((state) => state.pendingStartupByTabId)
  const agentStatusByPaneKey = useAppStore((state) => state.agentStatusByPaneKey)
  const agentStatusEpoch = useAppStore((state) => state.agentStatusEpoch)
  const runtimePaneTitlesByTabId = useAppStore((state) => state.runtimePaneTitlesByTabId)
  const [pendingCloseTabId, setPendingCloseTabId] = useState<string | null>(null)
  const autoCreatedRef = useRef(false)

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
    void createBotTab()
  }, [isActive, tabs.length])

  useEffect(() => {
    if (pendingCloseTabId && !tabs.some((tab) => tab.id === pendingCloseTabId)) {
      setPendingCloseTabId(null)
    }
  }, [pendingCloseTabId, tabs])

  const createTab = useCallback(() => {
    void createBotTab()
  }, [])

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

  const lifecycleByTabId = useMemo(() => {
    const state = {
      ptyIdsByTabId,
      terminalLayoutsByTabId,
      pendingStartupByTabId,
      agentStatusByPaneKey,
      agentStatusEpoch,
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
    terminalLayoutsByTabId
  ])

  return {
    tabs,
    activeTabId,
    lifecycleByTabId,
    pendingCloseTabId,
    createTab,
    activateTab,
    switchTab: switchBotTab,
    requestClose,
    confirmClose,
    cancelClose
  }
}
