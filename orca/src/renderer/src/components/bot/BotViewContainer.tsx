import { useCallback, useEffect } from 'react'
import { Plus } from 'lucide-react'
import { SYNC_FIT_PANES_EVENT } from '@/constants/terminal'
import { BOT_REQUEST_CLOSE_TAB_EVENT, type BotRequestCloseTabDetail } from '@/lib/bot-events'
import { focusTerminalTabSurface } from '@/lib/focus-terminal-tab-surface'
import { getShortcutPlatform } from '@/lib/shortcut-platform'
import { translate } from '@/i18n/i18n'
import { useAppStore } from '@/store'
import { BOT_WORKTREE_ID } from '../../../../shared/constants'
import { keybindingMatchesAction } from '../../../../shared/keybindings'
import { isProvenProcessExit } from '../../../../shared/terminal-exit-cause'
import TerminalPane from '../terminal-pane/TerminalPane'
import { resolveBotActiveTabId } from './bot-tab-actions'
import { BotTabBar } from './BotTabBar'
import { useBotSessions } from './use-bot-sessions'

export default function BotViewContainer({
  isActive
}: {
  isActive: boolean
}): React.JSX.Element {
  const {
    tabs,
    activeTabId,
    lifecycleByTabId,
    pendingCloseTabId,
    createTab,
    activateTab,
    switchTab,
    requestClose,
    confirmClose,
    cancelClose
  } = useBotSessions(isActive)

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

  useEffect(() => {
    if (!isActive) {
      return
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.repeat) {
        return
      }
      const state = useAppStore.getState()
      if (state.activeView !== 'bot') {
        return
      }
      const context =
        event.target instanceof HTMLElement &&
        event.target.classList.contains('xterm-helper-textarea')
          ? 'terminal'
          : 'app'
      const matches = (actionId: Parameters<typeof keybindingMatchesAction>[0]): boolean =>
        keybindingMatchesAction(actionId, event, getShortcutPlatform(), state.keybindings, {
          context,
          terminalShortcutPolicy: state.settings?.terminalShortcutPolicy
        })
      const consume = (): void => {
        event.preventDefault()
        event.stopPropagation()
        event.stopImmediatePropagation()
      }
      if (matches('tab.newTerminal')) {
        consume()
        createTab()
        return
      }
      if (matches('tab.close')) {
        const currentTabId = resolveBotActiveTabId(state)
        if (currentTabId) {
          consume()
          requestClose(currentTabId)
        }
        return
      }
      const direction = matches('tab.nextSameType') || matches('tab.nextAllTypes') || matches('tab.nextTerminal')
        ? 1
        : matches('tab.previousSameType') ||
            matches('tab.previousAllTypes') ||
            matches('tab.previousTerminal')
          ? -1
          : null
      if (direction !== null && switchTab(direction)) {
        consume()
      }
    }
    window.addEventListener('keydown', onKeyDown, { capture: true })
    return () => window.removeEventListener('keydown', onKeyDown, { capture: true })
  }, [createTab, isActive, requestClose, switchTab])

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

  return (
    <div
      className={
        isActive
          ? 'flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden'
          : 'hidden min-h-0 min-w-0 flex-1 flex-col'
      }
      inert={!isActive}
      aria-hidden={!isActive}
      data-bot-view-container=""
    >
      <BotTabBar
        tabs={tabs}
        activeTabId={activeTabId}
        lifecycleByTabId={lifecycleByTabId}
        pendingCloseTabId={pendingCloseTabId}
        onActivate={activateTab}
        onNewTab={createTab}
        onRequestClose={requestClose}
        onConfirmClose={confirmClose}
        onCancelClose={cancelClose}
      />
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
            )
          })}
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
          <p className="text-sm text-muted-foreground">
            {translate(
              'auto.components.bot.BotViewContainer.empty',
              'No BOT sessions yet. Start one with the default local agent.'
            )}
          </p>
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
