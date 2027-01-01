import type { AppState } from '@/store/types'
import { focusTerminalTabSurface } from '@/lib/focus-terminal-tab-surface'
import {
  requestBrowserFocus,
  type BrowserFocusTarget
} from '@/components/browser-pane/host-guest/browser-focus'
import {
  resolveModalReturnFocusAction,
  type ModalReturnFocusSurface
} from '@/hooks/modal-return-focus-action'

/**
 * Focus round-trip for the BOT surface (fullscreen view or companion drawer).
 *
 * Why a snapshot instead of raw activeElement: Radix-free surfaces still move
 * DOM focus asynchronously (xterm helper textareas mount a frame late), so the
 * pre-open element is often gone by close time. The captured surface mirrors
 * the modal return-focus contract: terminal leaf, browser page, or editor kind.
 */

const BOT_SURFACE_SELECTOR = '[data-bot-view-container]'

let capturedSurface: ModalReturnFocusSurface | null = null
let capturedElement: HTMLElement | null = null
let pendingFrames: number[] = []

function isRestorable(element: HTMLElement | null): element is HTMLElement {
  return element !== null && element !== document.body && element !== document.documentElement
}

function isInsideBotSurface(element: Element | null): boolean {
  return element instanceof HTMLElement && element.closest(BOT_SURFACE_SELECTOR) !== null
}

/** True when a key/pointer event originated inside the BOT surface (either presentation). */
export function isBotSurfaceEventTarget(target: EventTarget | null): boolean {
  return typeof Element !== 'undefined' && target instanceof Element && isInsideBotSurface(target)
}

/**
 * Records the surface holding focus before BOT takes it. A no-op while focus
 * is already inside BOT — an earlier capture (from the first open) is the
 * correct return target and must survive fullscreen↔drawer switches.
 */
export function captureBotReturnFocus(state: AppState): void {
  if (typeof document === 'undefined' || isInsideBotSurface(document.activeElement)) {
    return
  }
  const worktreeId = state.activeWorktreeId
  const tabType = state.activeTabType
  const activeElement =
    document.activeElement instanceof HTMLElement ? document.activeElement : null
  const browserPageId =
    worktreeId && tabType === 'browser'
      ? ((state.browserTabsByWorktree[worktreeId] ?? []).find(
          (workspace) => workspace.id === state.activeBrowserTabId
        )?.activePageId ?? null)
      : null
  const terminalTabId =
    worktreeId && tabType === 'terminal'
      ? (state.activeTabIdByWorktree[worktreeId] ?? state.activeTabId)
      : null
  const terminalLeafId = terminalTabId
    ? (state.terminalLayoutsByTabId[terminalTabId]?.activeLeafId ?? null)
    : null
  const browserTarget: BrowserFocusTarget =
    tabType === 'browser' && activeElement?.closest('[data-orca-browser-address-bar="true"]')
      ? 'address-bar'
      : 'webview'
  capturedElement = isRestorable(activeElement) ? activeElement : null
  capturedSurface = {
    tabType,
    worktreeId,
    browserPageId,
    browserTarget,
    terminalTabId,
    terminalLeafId
  }
}

function cancelPendingFrames(): void {
  for (const frameId of pendingFrames) {
    cancelAnimationFrame(frameId)
  }
  pendingFrames = []
}

function focusFirstMatchingSurface(selectors: string[]): void {
  for (const selector of selectors) {
    const target = document.querySelector<HTMLElement>(selector)
    if (!target) {
      continue
    }
    target.focus()
    if (document.activeElement === target || target.contains(document.activeElement)) {
      return
    }
  }
}

/**
 * Returns keyboard focus to the pre-BOT surface — but only when focus is still
 * on BOT or nowhere (body). Focus the user already moved to the project side
 * while the drawer stayed open is left alone.
 */
export function restoreBotReturnFocus(): void {
  if (typeof document === 'undefined') {
    return
  }
  const active = document.activeElement
  if (active !== null && active !== document.body && !isInsideBotSurface(active)) {
    return
  }
  const surface = capturedSurface
  const element = capturedElement
  capturedSurface = null
  capturedElement = null
  cancelPendingFrames()
  const action = resolveModalReturnFocusAction(surface)
  // Why defer: the store update that un-hides the project workbench commits in a
  // microtask after this call; focusing before then hits a display:none/inert
  // subtree and silently no-ops. A frame later the surface is reachable again.
  const run = (): void => {
    const focusCapturedElement = (): boolean => {
      if (!isRestorable(element) || !element.isConnected) {
        return false
      }
      element.focus()
      return document.activeElement === element || element.contains(document.activeElement)
    }
    if (action.kind === 'browser') {
      requestBrowserFocus({ pageId: action.pageId, target: action.target })
      return
    }
    if (action.kind === 'terminal') {
      focusTerminalTabSurface(action.tabId, action.leafId)
      return
    }
    if (action.kind === 'editor') {
      if (focusCapturedElement()) {
        return
      }
      focusFirstMatchingSurface([
        '.monaco-editor textarea',
        '.rich-markdown-editor[contenteditable="true"]',
        '.markdown-preview'
      ])
      return
    }
    if (action.kind === 'simulator') {
      if (focusCapturedElement()) {
        return
      }
      focusFirstMatchingSurface(['[data-orca-emulator-frame="true"] [tabindex]'])
      return
    }
    if (action.kind === 'surface') {
      focusFirstMatchingSurface(['.xterm-helper-textarea', '.monaco-editor textarea'])
    }
  }
  if (typeof requestAnimationFrame === 'function') {
    const frameId = requestAnimationFrame(() => {
      pendingFrames = pendingFrames.filter((id) => id !== frameId)
      run()
    })
    pendingFrames.push(frameId)
  } else {
    run()
  }
}
