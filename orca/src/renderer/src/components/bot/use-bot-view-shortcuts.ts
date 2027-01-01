import { useEffect } from 'react'
import { useAppStore } from '@/store'
import { getShortcutPlatform } from '@/lib/shortcut-platform'
import { keybindingMatchesAction } from '../../../../shared/keybindings'
import { resolveBotActiveTabId } from './bot-tab-actions'
import { isBotSurfaceEventTarget } from './bot-view-focus'
import type { useBotSessions } from './use-bot-sessions'

type BotSessionsApi = ReturnType<typeof useBotSessions>

/**
 * BOT-scoped tab shortcuts (Cmd/Ctrl+T new session, Cmd/Ctrl+W close, tab cycling).
 *
 * Why the ownership check: in drawer presentation the project worktree stays visible,
 * so chords must act on BOT only while the event target sits inside the BOT surface;
 * focus back in the project column returns the shortcuts to the project (#777).
 */
export function useBotViewShortcuts({
  isActive,
  createTab,
  requestClose,
  switchTab
}: Pick<BotSessionsApi, 'createTab' | 'requestClose' | 'switchTab'> & {
  isActive: boolean
}): void {
  useEffect(() => {
    if (!isActive) {
      return
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.repeat) {
        return
      }
      const state = useAppStore.getState()
      const botOwnsChord =
        state.activeView === 'bot' ||
        (state.botDrawerOpen && isBotSurfaceEventTarget(event.target))
      if (!botOwnsChord) {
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
      const direction =
        matches('tab.nextSameType') || matches('tab.nextAllTypes') || matches('tab.nextTerminal')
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
}
