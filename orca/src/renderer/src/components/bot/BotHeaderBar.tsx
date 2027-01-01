import React, { useEffect, useState } from 'react'
import { BookOpen, Gauge, RotateCcw, Settings, Sparkles } from 'lucide-react'
import type { TerminalTab } from '../../../../shared/terminal-tab-types'
import type { TuiAgent } from '../../../../shared/tui-agent'
import { translate } from '@/i18n/i18n'
import { cn } from '@/lib/utils'
import { useAppStore } from '@/store'
import {
  formatPoolHintTooltip,
  useQuotaRoutingRecommendation
} from '@/hooks/useQuotaRoutingRecommendation'
import {
  loadBotWorkspaceDirectories,
  resolveBotExecutionDirectory
} from '@/lib/bot-workspace-directories'
import { Button } from '@/components/ui/button'
import { BotContextPicker } from './BotContextPicker'
import { BotTasks } from './BotTasks'
import { BotRelayMenu } from './BotRelayMenu'
import { useBotTabLaunchInfo } from './bot-tab-launch-info'
import { botRelayPhaseLabel, type BotRelayState } from './bot-session-relay'

function AgentModelPoolBadge({
  tab,
  launchInfo
}: {
  tab: TerminalTab
  launchInfo: ReturnType<typeof useBotTabLaunchInfo>
}): React.JSX.Element {
  const agent = launchInfo?.agent ?? tab.launchAgent ?? null
  const model = launchInfo?.model ?? null
  const poolTooltip =
    launchInfo?.candidate && launchInfo.poolId
      ? formatPoolHintTooltip(launchInfo.candidate, launchInfo.pool)
      : null
  return (
    <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
      {agent ? <span className="font-medium text-foreground/80">{agent}</span> : null}
      {model ? <span className="truncate">· {model}</span> : null}
      {launchInfo?.tier === 'standard' ? (
        <span
          className="rounded-sm bg-status-warning-background px-1 py-0.5 text-[10px] text-status-warning"
          title={launchInfo.degradedReason ?? undefined}
        >
          {translate('auto.components.bot.BotHeaderBar.degradedStandard', 'standard')}
        </span>
      ) : null}
      {launchInfo?.poolId ? (
        <span
          className="max-w-40 truncate rounded-sm bg-muted px-1 py-0.5 text-[10px]"
          title={poolTooltip ?? launchInfo.poolId}
        >
          {launchInfo.poolId}
        </span>
      ) : null}
    </span>
  )
}

function BotCwdLabel({ tab }: { tab: TerminalTab }): React.JSX.Element | null {
  const configuredBotCwd = useAppStore((state) => state.settings?.botCwd)
  const [cwd, setCwd] = useState<string | null>(tab.startupCwd ?? null)
  useEffect(() => {
    if (tab.startupCwd) {
      setCwd(tab.startupCwd)
      return
    }
    let cancelled = false
    void loadBotWorkspaceDirectories(configuredBotCwd).then((directories) => {
      if (!cancelled) {
        setCwd(resolveBotExecutionDirectory(directories) ?? null)
      }
    })
    return () => {
      cancelled = true
    }
  }, [configuredBotCwd, tab.startupCwd])
  if (!cwd) {
    return null
  }
  return (
    <button
      type="button"
      className="min-w-0 max-w-56 truncate rounded-sm px-1 py-0.5 text-[11px] text-muted-foreground hover:bg-accent"
      title={translate(
        'auto.components.bot.BotHeaderBar.copyCwd',
        'Copy working directory: {{cwd}}',
        { cwd }
      )}
      onClick={() => {
        void navigator.clipboard?.writeText(cwd).catch(() => {})
      }}
    >
      {cwd}
    </button>
  )
}

export function BotHeaderBar({
  memoryOpen,
  onToggleMemory,
  tasksRef,
  isActive,
  tabs,
  activeTabId,
  pendingRestartTabId,
  restartingTabId,
  onNewTab,
  onRequestRestart,
  onConfirmRestart,
  onCancelRestart,
  relay,
  onRelay,
  onRelaySkipFlush,
  onRelayCancel
}: {
  memoryOpen?: boolean
  onToggleMemory?: () => void
  tasksRef?: React.Ref<() => void>
  isActive: boolean
  tabs: readonly TerminalTab[]
  activeTabId: string | null
  pendingRestartTabId: string | null
  restartingTabId: string | null
  onNewTab: () => void
  onRequestRestart: (tabId: string) => void
  onConfirmRestart: (tabId: string) => void
  onCancelRestart: () => void
  /** Live Flush & Relay state for the tab it was started on, if any. */
  relay?: { tabId: string; state: BotRelayState } | null
  onRelay?: (tabId: string, options?: { agent?: TuiAgent; closeSource?: boolean }) => void
  onRelaySkipFlush?: () => void
  onRelayCancel?: () => void
}): React.JSX.Element | null {
  const [conflictTab, setConflictTab] = useState<string | null>(null)
  const [relayCloseSource, setRelayCloseSource] = useState(false)
  const activeTab = tabs.find((tab) => tab.id === activeTabId) ?? null
  const launchInfo = useBotTabLaunchInfo(activeTab?.id ?? null)
  const quota = useQuotaRoutingRecommendation({ enabled: isActive, taskTier: 'heavy' })
  const openQuotaRoutingPage = useAppStore((state) => state.openQuotaRoutingPage)
  const openSettingsPage = useAppStore((state) => state.openSettingsPage)
  // The recommendation goes null while a decision refreshes or every pool is
  // down; the settings entry must not flicker with it, so it keys off the
  // routing service being configured, not off the current candidate list.
  const [quotaRoutingConfigured, setQuotaRoutingConfigured] = useState(false)
  useEffect(() => {
    if (!isActive) {
      return
    }
    const getStatus = window.api?.quotaRouting?.getStatus
    if (!getStatus) {
      setQuotaRoutingConfigured(false)
      return
    }
    let cancelled = false
    void getStatus()
      .then((status) => {
        if (!cancelled) {
          setQuotaRoutingConfigured(status.configLoaded && status.configError === null)
        }
      })
      .catch(() => {
        if (!cancelled) {
          setQuotaRoutingConfigured(false)
        }
      })
    return () => {
      cancelled = true
    }
  }, [isActive])

  if (!activeTab) {
    return null
  }

  const topCandidate = quota?.topCandidate ?? null
  // The pill only compares identity: same candidateId means the running tab is
  // already on the freshest heavy recommendation. Tabs without launch metadata
  // (restored sessions) have nothing to compare against.
  const recommendationChanged =
    launchInfo !== null &&
    topCandidate !== null &&
    topCandidate.candidateId !== launchInfo.candidateId
  const pendingRestartTab = pendingRestartTabId
    ? (tabs.find((tab) => tab.id === pendingRestartTabId) ?? null)
    : null
  const restarting = restartingTabId === activeTab.id
  const relayActive = relay !== null && relay !== undefined && relay.tabId === activeTab.id
  const relayBusy = relay != null || restarting

  return (
    <div
      className="flex min-h-9 shrink-0 flex-col border-b border-border bg-card/60"
      data-bot-header-bar=""
    >
      <div className="flex h-9 min-w-0 items-center gap-2 px-2">
        <AgentModelPoolBadge tab={activeTab} launchInfo={launchInfo} />
        <BotCwdLabel tab={activeTab} />
        <BotContextPicker />
        {isActive && !restartingTabId && (
          <BotTasks
            createRef={tasksRef}
            onConflict={(conflict) => setConflictTab(conflict ? activeTab.id : null)}
            key={activeTab.id}
            tabId={activeTab.id}
            defaultTitle={activeTab.customTitle ?? activeTab.title ?? 'BOT'}
          />
        )}
        <div className="flex-1" />
        {recommendationChanged && topCandidate ? (
          <span
            className={cn(
              'flex min-w-0 items-center gap-1.5 rounded-full border border-status-warning-border',
              'bg-status-warning-background px-2 py-0.5 text-[11px] text-status-warning'
            )}
            title={translate(
              'auto.components.bot.BotHeaderBar.recommendationChangedTitle',
              'A newer heavy recommendation is available'
            )}
          >
            <Sparkles className="size-3 shrink-0" />
            <span className="truncate">
              {translate(
                'auto.components.bot.BotHeaderBar.recommendationChanged',
                'Updated: {{agent}}',
                { agent: topCandidate.agent }
              )}
            </span>
            <button
              type="button"
              className="shrink-0 rounded-sm px-1 text-[10px] underline-offset-2 hover:underline"
              onClick={onNewTab}
            >
              {translate('auto.components.bot.BotHeaderBar.openNewTab', 'new tab')}
            </button>
            <button
              type="button"
              disabled={restarting}
              className="shrink-0 rounded-sm px-1 text-[10px] underline-offset-2 hover:underline disabled:opacity-50"
              onClick={() => onRequestRestart(activeTab.id)}
            >
              {translate('auto.components.bot.BotHeaderBar.restartForUpdate', 'restart')}
            </button>
            {onRelay ? (
              <button
                type="button"
                disabled={relayBusy}
                className="shrink-0 rounded-sm px-1 text-[10px] underline-offset-2 hover:underline disabled:opacity-50"
                onClick={() => onRelay(activeTab.id, { closeSource: relayCloseSource })}
              >
                {translate('auto.components.bot.BotHeaderBar.relayForUpdate', 'relay')}
              </button>
            ) : null}
          </span>
        ) : null}
        {onToggleMemory && (
          <Button
            variant={memoryOpen ? 'secondary' : 'ghost'}
            size="xs"
            aria-expanded={memoryOpen}
            onClick={onToggleMemory}
          >
            <BookOpen />
            {translate('bot.memory.label', 'Memory')}
            {conflictTab === activeTab.id && (
              <span
                role="img"
                aria-label={translate('bot.tasks.warning', 'Review task memory')}
                className="size-1.5 rounded-full bg-status-warning"
              />
            )}
          </Button>
        )}
        {onRelay ? (
          <BotRelayMenu
            tabId={activeTab.id}
            disabled={relayBusy}
            active={relayActive}
            closeSource={relayCloseSource}
            onCloseSourceChange={setRelayCloseSource}
            onRelay={onRelay}
          />
        ) : null}
        <button
          type="button"
          aria-label={translate(
            'auto.components.bot.BotHeaderBar.restartSession',
            'Restart session'
          )}
          disabled={restarting || relay != null}
          className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50"
          onClick={() => onRequestRestart(activeTab.id)}
        >
          <RotateCcw className={cn('size-3.5', restarting && 'animate-spin')} />
        </button>
        {quotaRoutingConfigured ? (
          <button
            type="button"
            aria-label={translate(
              'auto.components.bot.BotHeaderBar.openQuotaRouting',
              'Open Quota Routing'
            )}
            className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
            onClick={openQuotaRoutingPage}
          >
            <Gauge className="size-3.5" />
          </button>
        ) : null}
        <button
          type="button"
          aria-label={translate(
            'auto.components.bot.BotHeaderBar.openSettings',
            'BOT directory settings'
          )}
          className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
          onClick={openSettingsPage}
        >
          <Settings className="size-3.5" />
        </button>
      </div>
      {relayActive && relay ? (
        <div
          className="flex items-center justify-between gap-3 border-t border-border px-3 py-1.5 text-xs"
          data-bot-relay-status=""
        >
          <span className="min-w-0 truncate">{botRelayPhaseLabel(relay.state)}</span>
          <span className="flex shrink-0 items-center gap-1.5">
            {relay.state.stage === 'flush' && relay.state.flush === 'waiting' ? (
              <button
                type="button"
                className="rounded-md px-2 py-1 text-muted-foreground hover:bg-accent"
                onClick={onRelaySkipFlush}
              >
                {translate(
                  'auto.components.bot.BotHeaderBar.relaySkipWait',
                  'Skip wait — use snapshot'
                )}
              </button>
            ) : null}
            <button
              type="button"
              className="rounded-md px-2 py-1 text-muted-foreground hover:bg-accent"
              onClick={onRelayCancel}
            >
              {translate('auto.components.bot.BotHeaderBar.cancel', 'Cancel')}
            </button>
          </span>
        </div>
      ) : null}
      {pendingRestartTab ? (
        <div
          role="alertdialog"
          aria-label={translate(
            'auto.components.bot.BotHeaderBar.restartConfirmTitle',
            'Restart BOT session?'
          )}
          className="flex items-center justify-between gap-3 border-t border-border px-3 py-1.5 text-xs"
        >
          <span className="min-w-0 truncate">
            {translate(
              'auto.components.bot.BotHeaderBar.restartConfirmDescription',
              'Restart “{{title}}” with the latest recommendation? The current session will stop.',
              { title: pendingRestartTab.customTitle ?? pendingRestartTab.title }
            )}
          </span>
          <span className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              className="rounded-md px-2 py-1 text-muted-foreground hover:bg-accent"
              onClick={onCancelRestart}
            >
              {translate('auto.components.bot.BotHeaderBar.cancel', 'Cancel')}
            </button>
            <button
              type="button"
              className="rounded-md bg-primary px-2 py-1 text-primary-foreground hover:bg-primary/90"
              onClick={() => onConfirmRestart(pendingRestartTab.id)}
            >
              {translate('auto.components.bot.BotHeaderBar.confirmRestart', 'Restart')}
            </button>
          </span>
        </div>
      ) : null}
    </div>
  )
}
