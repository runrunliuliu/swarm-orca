import { useCallback, useEffect, useState } from 'react'
import { Gauge, Plus, Settings, TriangleAlert, X } from 'lucide-react'
import { SYNC_FIT_PANES_EVENT } from '@/constants/terminal'
import { BOT_REQUEST_CLOSE_TAB_EVENT, type BotRequestCloseTabDetail } from '@/lib/bot-events'
import {
  invalidateBotWorkspaceDirectoriesCache,
  loadBotWorkspaceDirectories
} from '@/lib/bot-workspace-directories'
import type { BotViewMode, BotWorkspaceDirectories } from '../../../../shared/ui-chrome-types'
import { focusTerminalTabSurface } from '@/lib/focus-terminal-tab-surface'
import { translate } from '@/i18n/i18n'
import { useAppStore } from '@/store'
import { BOT_WORKTREE_ID } from '../../../../shared/constants'
import { isProvenProcessExit } from '../../../../shared/terminal-exit-cause'
import TerminalPane from '../terminal-pane/TerminalPane'
import { resolveBotActiveTabId } from './bot-tab-actions'
import { BotDrawerResizeHandle } from './BotDrawerChrome'
import { useBotViewShortcuts } from './use-bot-view-shortcuts'
import { useBotMemoryPanel } from './use-bot-memory'
import { BotMemoryDrawer } from './BotMemoryDrawer'
import { BotHeaderBar } from './BotHeaderBar'
import { BotTabBar } from './BotTabBar'
import { BotTopBarControls } from './BotTopBarControls'
import { useBotSessions, type BotSessionLaunchNotice } from './use-bot-sessions'

export default function BotViewContainer({
  isActive,
  presentation,
  topBarRightInset = '0.5rem'
}: {
  isActive: boolean
  presentation: BotViewMode
  topBarRightInset?: string
}): React.JSX.Element {
  const {
    tabs,
    activeTabId,
    lifecycleByTabId,
    titleInfoByTabId,
    pendingCloseTabId,
    pendingRestartTabId,
    restartingTabId,
    launchNotice,
    createTab,
    createTabWithAgent,
    activateTab,
    switchTab,
    requestClose,
    confirmClose,
    cancelClose,
    requestRestart,
    confirmRestart,
    cancelRestart,
    relay,
    requestRelay,
    skipRelayFlush,
    cancelRelay
  } = useBotSessions(isActive)
  const memory = useBotMemoryPanel(isActive)
  const configuredBotCwd = useAppStore((state) => state.settings?.botCwd)
  const botDrawerWidth = useAppStore((state) => state.botDrawerWidth)
  const setTabCustomTitle = useAppStore((state) => state.setTabCustomTitle)
  const updateSettings = useAppStore((state) => state.updateSettings)
  const openQuotaRoutingPage = useAppStore((state) => state.openQuotaRoutingPage)
  const openSettingsPage = useAppStore((state) => state.openSettingsPage)
  const [botDirectories, setBotDirectories] = useState<BotWorkspaceDirectories | null>(null)
  const [dismissedNotice, setDismissedNotice] = useState<BotSessionLaunchNotice | null>(null)
  const showLaunchNotice =
    tabs.length > 0 && launchNotice !== null && launchNotice !== dismissedNotice

  useEffect(() => {
    if (!isActive) {
      return
    }
    let cancelled = false
    void loadBotWorkspaceDirectories(configuredBotCwd).then((directories) => {
      if (!cancelled) {
        setBotDirectories(directories)
      }
    })
    return () => {
      cancelled = true
    }
  }, [configuredBotCwd, isActive])

  const resetBotCwdToDefault = useCallback(() => {
    invalidateBotWorkspaceDirectoriesCache()
    void updateSettings({ botCwd: '' })
  }, [updateSettings])

  useEffect(() => {
    if (!isActive) {
      return
    }
    const tabId = resolveBotActiveTabId(useAppStore.getState()) ?? activeTabId
    if (!tabId) {
      return
    }
    const frameId = requestAnimationFrame(() => {
      focusTerminalTabSurface(tabId)
      window.dispatchEvent(new Event(SYNC_FIT_PANES_EVENT))
    })
    return () => cancelAnimationFrame(frameId)
  }, [activeTabId, isActive])

  // Why: refit on every presentation/width change so xterm columns track the
  // docked drawer drag and the fullscreen↔drawer swap without a remount (#777).
  useEffect(() => {
    if (!isActive) {
      return
    }
    const frameId = requestAnimationFrame(() => {
      window.dispatchEvent(new Event(SYNC_FIT_PANES_EVENT))
    })
    return () => cancelAnimationFrame(frameId)
  }, [botDrawerWidth, isActive, presentation])

  useBotViewShortcuts({ isActive, createTab, requestClose, switchTab })

  useEffect(() => {
    const onRequestClose = (event: Event): void => {
      const detail = (event as CustomEvent<BotRequestCloseTabDetail>).detail
      const tabId = typeof detail?.tabId === 'string' ? detail.tabId : null
      if (!tabId) {
        return
      }
      const state = useAppStore.getState()
      if (!(state.tabsByWorktree?.[BOT_WORKTREE_ID] ?? []).some((tab) => tab.id === tabId)) {
        return
      }
      event.preventDefault()
      requestClose(tabId)
    }
    window.addEventListener(BOT_REQUEST_CLOSE_TAB_EVENT, onRequestClose)
    return () => window.removeEventListener(BOT_REQUEST_CLOSE_TAB_EVENT, onRequestClose)
  }, [requestClose])

  const handlePtyExit = useCallback((tabId: string, ptyId: string, exitCode?: number): void => {
    const state = useAppStore.getState()
    if (state.consumeSuppressedPtyExit(ptyId)) {
      return
    }
    if (exitCode !== undefined && !isProvenProcessExit(exitCode)) {
      state.markUnverifiedPtyLoss(tabId)
      return
    }
    // Why: keep the BOT tab mounted so its final output stays visible; only clear liveness so
    // the lifecycle becomes pty=exited and closing that exited tab skips the running confirm.
    if (state.pendingStartupByTabId?.[tabId]) {
      state.consumeTabStartupCommand?.(tabId)
    }
    state.clearTabPtyId?.(tabId, ptyId)
    const layout = state.terminalLayoutsByTabId?.[tabId]
    const ptyBindings = layout?.ptyIdsByLeafId
    if (ptyBindings && Object.values(ptyBindings).includes(ptyId)) {
      const remaining = Object.fromEntries(
        Object.entries(ptyBindings).filter(([, boundPtyId]) => boundPtyId !== ptyId)
      )
      state.setTabLayout?.(tabId, {
        ...layout,
        ...(Object.keys(remaining).length > 0
          ? { ptyIdsByLeafId: remaining }
          : { ptyIdsByLeafId: undefined })
      })
    }
  }, [])

  const isDrawer = presentation === 'drawer'
  return (
    <div
      className={
        isActive
          ? isDrawer
            ? // Why: relative anchors the drag handle; shrink-0 + fixed width keep the
              // drawer from being squeezed by the project column's flex-1 claim.
              'relative flex min-h-0 shrink-0 flex-col overflow-hidden border-l border-border'
            : 'flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden'
          : 'hidden min-h-0 min-w-0 flex-1 flex-col'
      }
      style={isActive && isDrawer ? { width: botDrawerWidth } : undefined}
      inert={!isActive}
      aria-hidden={!isActive}
      data-bot-view-container=""
    >
      <BotDrawerResizeHandle presentation={presentation} />
      <BotTabBar
        tabs={tabs}
        activeTabId={activeTabId}
        lifecycleByTabId={lifecycleByTabId}
        titleInfoByTabId={titleInfoByTabId}
        pendingCloseTabId={pendingCloseTabId}
        onActivate={activateTab}
        onNewTab={(agent) => void createTabWithAgent(agent)}
        onRequestClose={requestClose}
        onConfirmClose={confirmClose}
        onCancelClose={cancelClose}
        onSetCustomTitle={setTabCustomTitle}
        rightInset={topBarRightInset}
        trailing={<BotTopBarControls isActive={isActive} presentation={presentation} />}
      />
      {tabs.length > 0 ? (
        <BotHeaderBar
          {...memory.header}
          isActive={isActive}
          tabs={tabs}
          activeTabId={activeTabId}
          pendingRestartTabId={pendingRestartTabId}
          restartingTabId={restartingTabId}
          onNewTab={createTab}
          onRequestRestart={requestRestart}
          onConfirmRestart={confirmRestart}
          onCancelRestart={cancelRestart}
          relay={relay}
          onRelay={requestRelay}
          onRelaySkipFlush={skipRelayFlush}
          onRelayCancel={cancelRelay}
        />
      ) : null}
      {showLaunchNotice && launchNotice ? (
        <div className="flex shrink-0 items-center gap-2 border-b border-status-warning-border bg-status-warning-background px-3 py-1.5 text-xs text-status-warning">
          <TriangleAlert className="size-3.5 shrink-0" />
          {launchNotice.kind === 'unavailable' ? (
            <>
              <span className="min-w-0 flex-1 truncate">
                {launchNotice.reason === 'routing-unavailable'
                  ? translate(
                      'auto.components.bot.BotViewContainer.routingUnavailable',
                      'No BOT agent can launch right now — every quota pool is cooling down or at capacity.'
                    )
                  : launchNotice.reason === 'remote-error'
                    ? translate(
                        'auto.components.bot.BotViewContainer.remoteError',
                        'The paired host could not start a BOT session.'
                      )
                    : translate(
                        'auto.components.bot.BotViewContainer.noAgent',
                        'No local TUI agent is available for BOT sessions.'
                      )}
                {launchNotice.detail ? ` — ${launchNotice.detail}` : ''}
              </span>
              <button
                type="button"
                className="inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-0.5 font-medium hover:bg-accent"
                onClick={openSettingsPage}
              >
                <Settings className="size-3" />
                {translate('auto.components.bot.BotViewContainer.openSettings', 'Settings')}
              </button>
              <button
                type="button"
                className="inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-0.5 font-medium hover:bg-accent"
                onClick={openQuotaRoutingPage}
              >
                <Gauge className="size-3" />
                {translate(
                  'auto.components.bot.BotViewContainer.openQuotaRouting',
                  'Quota Routing'
                )}
              </button>
            </>
          ) : launchNotice.kind === 'relay-task-conflict' ? (
            <span className="min-w-0 flex-1 truncate">
              {translate(
                'auto.components.bot.BotViewContainer.relayTaskConflict',
                'A task with this name already exists — bind it from the Tasks menu, then retry the relay.'
              )}
            </span>
          ) : (
            <span className="min-w-0 flex-1 truncate">
              {launchNotice.kind === 'relay-failed'
                ? translate(
                    'auto.components.bot.BotViewContainer.relayFailed',
                    'The BOT session could not be relayed.'
                  )
                : translate(
                    'auto.components.bot.BotViewContainer.restartFailed',
                    'The BOT session could not be restarted.'
                  )}
            </span>
          )}
          <button
            type="button"
            aria-label={translate('auto.components.bot.BotViewContainer.dismiss', 'Dismiss')}
            className="flex size-5 shrink-0 items-center justify-center rounded-md hover:bg-accent"
            onClick={() => setDismissedNotice(launchNotice)}
          >
            <X className="size-3" />
          </button>
        </div>
      ) : null}
      {botDirectories?.botCwdFallback ? (
        <div className="flex shrink-0 items-center gap-2 border-b border-status-warning-border bg-status-warning-background px-3 py-1.5 text-xs text-status-warning">
          <TriangleAlert className="size-3.5 shrink-0" />
          <span className="min-w-0 flex-1 truncate">
            {translate(
              'auto.components.bot.BotViewContainer.botCwdFallback',
              'Configured BOT directory “{{cwd}}” is unavailable; running in the default directory.',
              { cwd: botDirectories.configuredBotCwd ?? '' }
            )}
          </span>
          <button
            type="button"
            className="shrink-0 rounded-md px-2 py-0.5 font-medium hover:bg-accent"
            onClick={resetBotCwdToDefault}
          >
            {translate(
              'auto.components.bot.BotViewContainer.useDefaultDirectory',
              'Use default directory'
            )}
          </button>
        </div>
      ) : null}
      {tabs.length > 0 ? (
        <div className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden">
          {tabs.map((tab) => {
            const selected = tab.id === activeTabId
            const visible = isActive && selected
            return (
              <div
                key={tab.id}
                className={selected ? 'absolute inset-0 flex' : 'hidden'}
                inert={!visible}
                aria-hidden={!visible}
                data-bot-pane-tab-id={tab.id}
              >
                <div className="relative min-w-0 flex-1">
                  <TerminalPane
                    key={`${tab.id}-${tab.generation ?? 0}`}
                    tabId={tab.id}
                    worktreeId={BOT_WORKTREE_ID}
                    cwd={tab.startupCwd}
                    isActive={visible}
                    isVisible={visible}
                    isWorktreeActive={visible}
                    onPtyExit={(ptyId, exitCode) => handlePtyExit(tab.id, ptyId, exitCode)}
                    onCloseTab={() => requestClose(tab.id)}
                  />
                </div>
                <BotMemoryDrawer
                  tabId={tab.id}
                  open={visible && memory.header.memoryOpen}
                  onCreate={memory.create}
                />
              </div>
            )
          })}
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
          {launchNotice?.kind === 'unavailable' ? (
            <>
              <TriangleAlert className="size-5 text-status-warning" />
              <p className="max-w-md text-sm text-muted-foreground">
                {launchNotice.reason === 'routing-unavailable'
                  ? translate(
                      'auto.components.bot.BotViewContainer.routingUnavailable',
                      'No BOT agent can launch right now — every quota pool is cooling down or at capacity.'
                    )
                  : launchNotice.reason === 'remote-error'
                    ? translate(
                        'auto.components.bot.BotViewContainer.remoteError',
                        'The paired host could not start a BOT session.'
                      )
                    : translate(
                        'auto.components.bot.BotViewContainer.noAgent',
                        'No local TUI agent is available for BOT sessions.'
                      )}
              </p>
              {launchNotice.detail ? (
                <p className="max-w-md text-xs text-muted-foreground/80">{launchNotice.detail}</p>
              ) : null}
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  className="inline-flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-xs font-medium hover:bg-accent"
                  onClick={openSettingsPage}
                >
                  <Settings className="size-3.5" />
                  {translate('auto.components.bot.BotViewContainer.openSettings', 'Settings')}
                </button>
                <button
                  type="button"
                  className="inline-flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-xs font-medium hover:bg-accent"
                  onClick={openQuotaRoutingPage}
                >
                  <Gauge className="size-3.5" />
                  {translate(
                    'auto.components.bot.BotViewContainer.openQuotaRouting',
                    'Quota Routing'
                  )}
                </button>
              </div>
            </>
          ) : (
            <p className="text-sm text-muted-foreground">
              {translate(
                'auto.components.bot.BotViewContainer.empty',
                'No BOT sessions yet. Start one with the recommended agent.'
              )}
            </p>
          )}
          <button
            type="button"
            className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90"
            onClick={createTab}
          >
            <Plus className="size-3.5" />
            {translate('auto.components.bot.BotViewContainer.newSession', 'New BOT session')}
          </button>
        </div>
      )}
    </div>
  )
}
