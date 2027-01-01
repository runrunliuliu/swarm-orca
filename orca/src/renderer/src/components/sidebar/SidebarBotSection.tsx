import React, { useMemo } from 'react'
import { Bot } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { AgentStateDot } from '@/components/AgentStateDot'
import { ContextMenu, ContextMenuTrigger } from '@/components/ui/context-menu'
import { isPairedWebClientWindow } from '@/lib/desktop-window-chrome'
import { getAgentLabel } from '@/lib/agent-catalog'
import { cn } from '@/lib/utils'
import { translate } from '@/i18n/i18n'
import { useAppStore } from '@/store'
import type { AppState } from '@/store/types'
import type { TerminalTab } from '../../../../shared/terminal-tab-types'
import { BOT_WORKTREE_ID } from '../../../../shared/constants'
import { describeBotTabLifecycle, type BotTabLifecycle } from '../bot/bot-tab-lifecycle'
import { EMPTY_BOT_TABS, resolveBotActiveTabId } from '../bot/bot-tab-actions'
import { useBotTabLaunchInfo, type BotTabLaunchInfo } from '../bot/bot-tab-launch-info'
import { HideSidebarMenu } from './sidebar-nav-controls'

const WORK_PRIORITY = { idle: 0, done: 1, working: 2, waiting: 3 } satisfies Record<
  BotTabLifecycle['work'],
  number
>

const EMPTY_PTY_IDS: AppState['ptyIdsByTabId'] = {}
const EMPTY_LAYOUTS: AppState['terminalLayoutsByTabId'] = {}
const EMPTY_STARTUP: AppState['pendingStartupByTabId'] = {}
const EMPTY_AGENT_STATUS: AppState['agentStatusByPaneKey'] = {}
const EMPTY_RUNTIME_TITLES: AppState['runtimePaneTitlesByTabId'] = {}
const EMPTY_ACTIVE_TAB_IDS: AppState['activeTabIdByWorktree'] = {}
const EMPTY_GROUPS: AppState['groupsByWorktree'] = {}
const EMPTY_ACTIVE_GROUP_IDS: AppState['activeGroupIdByWorktree'] = {}
const EMPTY_UNIFIED_TABS: AppState['unifiedTabsByWorktree'] = {}

function botCardSubtitle(tab: TerminalTab | null, launchInfo: BotTabLaunchInfo | null): string {
  const agent = launchInfo?.agent ?? tab?.launchAgent ?? null
  if (agent) {
    const parts = [getAgentLabel(agent)]
    if (launchInfo?.model) {
      parts.push(launchInfo.model)
    }
    if (launchInfo && launchInfo.tier !== 'default') {
      parts.push(launchInfo.tier)
    }
    return parts.join(' · ')
  }
  if (tab) {
    return tab.customTitle ?? tab.title
  }
  return translate('auto.components.sidebar.SidebarBotSection.cardHint', 'Click to start')
}

export default function SidebarBotSection(): React.JSX.Element | null {
  useTranslation()
  const showBotSection = useAppStore((s) => s.settings?.showBotSection !== false)
  const activeView = useAppStore((s) => s.activeView)
  const botDrawerOpen = useAppStore((s) => s.botDrawerOpen)
  const openBotPage = useAppStore((s) => s.openBotPage)
  const updateSettings = useAppStore((s) => s.updateSettings)
  const tabs = useAppStore((s) => s.tabsByWorktree?.[BOT_WORKTREE_ID] ?? EMPTY_BOT_TABS)
  const ptyIdsByTabId = useAppStore((s) => s.ptyIdsByTabId ?? EMPTY_PTY_IDS)
  const terminalLayoutsByTabId = useAppStore((s) => s.terminalLayoutsByTabId ?? EMPTY_LAYOUTS)
  const pendingStartupByTabId = useAppStore((s) => s.pendingStartupByTabId ?? EMPTY_STARTUP)
  const agentStatusByPaneKey = useAppStore((s) => s.agentStatusByPaneKey ?? EMPTY_AGENT_STATUS)
  const unreadAgentCompletionPanes = useAppStore((s) => s.unreadAgentCompletionPanes)
  const agentStatusEpoch = useAppStore((s) => s.agentStatusEpoch)
  const runtimePaneTitlesByTabId = useAppStore(
    (s) => s.runtimePaneTitlesByTabId ?? EMPTY_RUNTIME_TITLES
  )
  const activeTabIdByWorktree = useAppStore((s) => s.activeTabIdByWorktree ?? EMPTY_ACTIVE_TAB_IDS)
  const groupsByWorktree = useAppStore((s) => s.groupsByWorktree ?? EMPTY_GROUPS)
  const activeGroupIdByWorktree = useAppStore(
    (s) => s.activeGroupIdByWorktree ?? EMPTY_ACTIVE_GROUP_IDS
  )
  const unifiedTabsByWorktree = useAppStore((s) => s.unifiedTabsByWorktree ?? EMPTY_UNIFIED_TABS)
  const botBriefingUnread = useAppStore((s) => s.botBriefingUnread)

  const activeTabId = useMemo(
    () =>
      resolveBotActiveTabId({
        tabsByWorktree: { [BOT_WORKTREE_ID]: tabs },
        activeTabIdByWorktree,
        groupsByWorktree,
        activeGroupIdByWorktree,
        unifiedTabsByWorktree
      }),
    [activeGroupIdByWorktree, activeTabIdByWorktree, groupsByWorktree, tabs, unifiedTabsByWorktree]
  )
  const activeTab = tabs.find((tab) => tab.id === activeTabId) ?? null
  const launchInfo = useBotTabLaunchInfo(activeTab?.id ?? null)
  const subtitle = botCardSubtitle(activeTab, launchInfo)

  const summary = useMemo(() => {
    const state = {
      ptyIdsByTabId,
      terminalLayoutsByTabId,
      pendingStartupByTabId,
      agentStatusByPaneKey,
      agentStatusEpoch,
      unreadAgentCompletionPanes,
      runtimePaneTitlesByTabId
    }
    let dotState: BotTabLifecycle['work'] = 'idle'
    let running = 0
    for (const tab of tabs) {
      const lifecycle: BotTabLifecycle = describeBotTabLifecycle({
        tab,
        state,
        viewMounted: activeView === 'bot' || botDrawerOpen
      })
      if (lifecycle.pty !== 'exited') {
        running += 1
      }
      if (WORK_PRIORITY[lifecycle.work] > WORK_PRIORITY[dotState]) {
        dotState = lifecycle.work
      }
    }
    return { count: tabs.length, running, dotState }
  }, [
    activeView,
    botDrawerOpen,
    agentStatusByPaneKey,
    agentStatusEpoch,
    pendingStartupByTabId,
    ptyIdsByTabId,
    runtimePaneTitlesByTabId,
    tabs,
    terminalLayoutsByTabId,
    unreadAgentCompletionPanes
  ])

  if (!showBotSection || isPairedWebClientWindow()) {
    return null
  }
  const active = activeView === 'bot' || botDrawerOpen
  // An unread briefing surfaces as the same 'done' dot a finished BOT turn
  // uses; working/waiting tab states still outrank it, and it renders even
  // with zero running sessions so the badge is not gated on tab count.
  const briefingDot: BotTabLifecycle['work'] = botBriefingUnread ? 'done' : 'idle'
  const dotState =
    WORK_PRIORITY[summary.dotState] >= WORK_PRIORITY[briefingDot]
      ? summary.dotState
      : briefingDot
  const showStatusDot = summary.running > 0 || dotState !== 'idle'
  const hideSection = (): void => {
    void updateSettings?.({ showBotSection: false })
  }
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <div className="mt-2 px-2">
          <div className="flex h-8 min-w-0 items-center" data-sidebar-section-title="bot">
            <span className="min-w-0 select-none pl-2 pr-0.5 text-xs font-semibold text-muted-foreground/80">
              {translate('auto.components.sidebar.SidebarBotSection.title', 'BOT')}
            </span>
          </div>
          <button
            type="button"
            onClick={openBotPage}
            aria-current={active ? 'page' : undefined}
            data-bot-entry-card=""
            className={cn(
              'mt-1 flex w-full min-w-0 items-center gap-2.5 rounded-lg border px-2 py-1.5 text-left transition-colors',
              'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-worktree-sidebar-ring',
              active
                ? 'border-worktree-sidebar-border bg-worktree-sidebar-accent text-worktree-sidebar-accent-foreground'
                : 'border-transparent worktree-sidebar-card-hover'
            )}
          >
            <span className="flex w-5 shrink-0 items-center justify-center" data-bot-status-slot="">
              {showStatusDot ? (
                <AgentStateDot state={dotState} size="sm" title={null} />
              ) : null}
            </span>
            <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-primary/10 text-primary">
              <Bot className="size-3.5" strokeWidth={2} />
            </span>
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="flex min-w-0 items-center gap-1.5">
                <span className="min-w-0 truncate text-[13px] font-medium leading-4">
                  {translate(
                    'auto.components.sidebar.SidebarBotSection.cardTitle',
                    'Deep Agent BOT'
                  )}
                </span>
                {summary.count > 0 ? (
                  <span className="inline-flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-full border border-worktree-sidebar-border px-1.5 text-[10px] font-medium leading-none tabular-nums text-muted-foreground">
                    {summary.count}
                  </span>
                ) : null}
              </span>
              <span className="min-w-0 truncate text-[11px] leading-4 text-muted-foreground">
                {subtitle}
              </span>
            </span>
            <span className="sr-only">
              {translate(
                'auto.components.sidebar.SidebarBotSection.status',
                '{{count}} BOT sessions',
                { count: summary.count }
              )}
            </span>
          </button>
        </div>
      </ContextMenuTrigger>
      <HideSidebarMenu onHide={hideSection} />
    </ContextMenu>
  )
}
