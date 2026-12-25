import React, { useMemo } from 'react'
import { Bot } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { AgentStateDot, type AgentDotState } from '@/components/AgentStateDot'
import { ContextMenu, ContextMenuTrigger } from '@/components/ui/context-menu'
import { isPairedWebClientWindow } from '@/lib/desktop-window-chrome'
import { cn } from '@/lib/utils'
import { translate } from '@/i18n/i18n'
import { useAppStore } from '@/store'
import type { AppState } from '@/store/types'
import { BOT_WORKTREE_ID } from '../../../../shared/constants'
import { describeBotTabLifecycle, type BotTabLifecycle } from '../bot/bot-tab-lifecycle'
import { EMPTY_BOT_TABS } from '../bot/bot-tab-actions'
import { HideSidebarMenu } from './sidebar-nav-controls'

const EMPTY_PTY_IDS: AppState['ptyIdsByTabId'] = {}
const EMPTY_LAYOUTS: AppState['terminalLayoutsByTabId'] = {}
const EMPTY_STARTUP: AppState['pendingStartupByTabId'] = {}
const EMPTY_AGENT_STATUS: AppState['agentStatusByPaneKey'] = {}
const EMPTY_RUNTIME_TITLES: AppState['runtimePaneTitlesByTabId'] = {}

export default function SidebarBotSection(): React.JSX.Element | null {
  useTranslation()
  const showBotSection = useAppStore((s) => s.settings?.showBotSection !== false)
  const activeView = useAppStore((s) => s.activeView)
  const openBotPage = useAppStore((s) => s.openBotPage)
  const updateSettings = useAppStore((s) => s.updateSettings)
  const tabs = useAppStore((s) => s.tabsByWorktree?.[BOT_WORKTREE_ID] ?? EMPTY_BOT_TABS)
  const ptyIdsByTabId = useAppStore((s) => s.ptyIdsByTabId ?? EMPTY_PTY_IDS)
  const terminalLayoutsByTabId = useAppStore((s) => s.terminalLayoutsByTabId ?? EMPTY_LAYOUTS)
  const pendingStartupByTabId = useAppStore((s) => s.pendingStartupByTabId ?? EMPTY_STARTUP)
  const agentStatusByPaneKey = useAppStore((s) => s.agentStatusByPaneKey ?? EMPTY_AGENT_STATUS)
  const agentStatusEpoch = useAppStore((s) => s.agentStatusEpoch)
  const runtimePaneTitlesByTabId = useAppStore((s) => s.runtimePaneTitlesByTabId ?? EMPTY_RUNTIME_TITLES)

  const summary = useMemo(() => {
    const state = {
      ptyIdsByTabId,
      terminalLayoutsByTabId,
      pendingStartupByTabId,
      agentStatusByPaneKey,
      agentStatusEpoch,
      runtimePaneTitlesByTabId
    }
    let working = 0
    let waiting = 0
    let running = 0
    for (const tab of tabs) {
      const lifecycle: BotTabLifecycle = describeBotTabLifecycle({
        tab,
        state,
        viewMounted: activeView === 'bot'
      })
      if (lifecycle.pty !== 'exited') {
        running += 1
      }
      if (lifecycle.work === 'working') {
        working += 1
      } else if (lifecycle.work === 'waiting') {
        waiting += 1
      }
    }
    const dotState: AgentDotState | null =
      waiting > 0 ? 'waiting' : working > 0 ? 'working' : null
    return { count: tabs.length, running, working, waiting, dotState }
  }, [
    activeView,
    agentStatusByPaneKey,
    agentStatusEpoch,
    pendingStartupByTabId,
    ptyIdsByTabId,
    runtimePaneTitlesByTabId,
    tabs,
    terminalLayoutsByTabId
  ])

  if (!showBotSection || isPairedWebClientWindow()) {
    return null
  }
  const active = activeView === 'bot'
  const hideSection = (): void => {
    void updateSettings?.({ showBotSection: false })
  }
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <div
          className="mt-2 flex h-8 min-w-0 items-center justify-between gap-1.5 px-2"
          data-sidebar-section-title="bot"
        >
          <button
            type="button"
            onClick={openBotPage}
            aria-current={active ? 'page' : undefined}
            className={cn(
              'flex min-w-0 flex-1 items-center gap-1 rounded-md px-2 py-1 text-left text-xs font-semibold transition-colors',
              active
                ? 'bg-worktree-sidebar-accent text-worktree-sidebar-accent-foreground'
                : 'text-muted-foreground/80 hover:bg-worktree-sidebar-foreground/8 hover:text-worktree-sidebar-foreground'
            )}
          >
            <Bot className="size-3.5 shrink-0" strokeWidth={2} />
            <span className="min-w-0 truncate">
              {translate('auto.components.sidebar.SidebarBotSection.title', 'BOT')}
            </span>
          </button>
          <div
            className="flex shrink-0 items-center gap-1 text-[11px] text-muted-foreground"
            aria-label={translate(
              'auto.components.sidebar.SidebarBotSection.status',
              '{{count}} BOT sessions',
              { count: summary.count }
            )}
          >
            {summary.dotState ? <AgentStateDot state={summary.dotState} size="sm" title={null} /> : null}
            <span>{summary.count}</span>
          </div>
        </div>
      </ContextMenuTrigger>
      <HideSidebarMenu onHide={hideSection} />
    </ContextMenu>
  )
}
