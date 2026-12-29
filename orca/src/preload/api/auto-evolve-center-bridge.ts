import { ipcRenderer } from 'electron'
import {
  AUTO_EVOLVE_CENTER_FEED_CHANNEL,
  type AutoEvolveAttentionState,
  type AutoEvolveAttentionTarget,
  type AutoEvolveCenterDiagnosticsContext,
  type AutoEvolveCenterFeedMessage,
  type AutoEvolveCenterPerfReport,
  type AutoEvolveCenterRequest,
  type AutoEvolveCenterResult,
  type AutoEvolveLiveRequest,
  type AutoEvolveLiveResult
} from '../../shared/auto-evolve-center-types'
import type { PreloadApi } from '../api-types'

const FEED_CHANNEL = AUTO_EVOLVE_CENTER_FEED_CHANNEL

// One ipcRenderer listener fans out to every subscriber in this renderer;
// the main process refcounts webContents-level subscriptions itself.
const feedListeners = new Set<(message: AutoEvolveCenterFeedMessage) => void>()
let feedWired = false

function onFeedMessage(_event: unknown, message: AutoEvolveCenterFeedMessage): void {
  for (const listener of feedListeners) {
    listener(message)
  }
}

export const autoEvolveCenterApi = {
  request: (
    request: AutoEvolveCenterRequest,
    diagnostics?: AutoEvolveCenterDiagnosticsContext
  ): Promise<AutoEvolveCenterResult> =>
    ipcRenderer.invoke('autoEvolveCenter:request', request, diagnostics),
  live: (request: AutoEvolveLiveRequest): Promise<AutoEvolveLiveResult> =>
    ipcRenderer.invoke('autoEvolveCenter:live', request),
  subscribeFeed: (listener: (message: AutoEvolveCenterFeedMessage) => void): (() => void) => {
    feedListeners.add(listener)
    if (!feedWired) {
      feedWired = true
      ipcRenderer.on(FEED_CHANNEL, onFeedMessage)
      // Lifecycle channels pair with ipcMain.on in main — send, not invoke.
      ipcRenderer.send('autoEvolveCenter:feed-subscribe')
    }
    return () => {
      feedListeners.delete(listener)
      if (feedListeners.size === 0 && feedWired) {
        feedWired = false
        ipcRenderer.removeListener(FEED_CHANNEL, onFeedMessage)
        ipcRenderer.send('autoEvolveCenter:feed-unsubscribe')
      }
    }
  },
  refreshFeed: (diagnostics?: AutoEvolveCenterDiagnosticsContext): Promise<void> =>
    ipcRenderer.invoke('autoEvolveCenter:feed-refresh', diagnostics),
  reportDiagnostics: (report: AutoEvolveCenterPerfReport): Promise<void> =>
    ipcRenderer.invoke('autoEvolveCenter:diagnostics', report),
  getAttentionState: (): Promise<AutoEvolveAttentionState> =>
    ipcRenderer.invoke('autoEvolveCenter:attentionState'),
  snoozeAttention: (key: string, delayMs: number): Promise<AutoEvolveAttentionState> =>
    ipcRenderer.invoke('autoEvolveCenter:attentionSnooze', key, delayMs),
  dismissAttention: (key: string): Promise<AutoEvolveAttentionState> =>
    ipcRenderer.invoke('autoEvolveCenter:attentionDismiss', key),
  onAttentionUpdated: (listener: (state: AutoEvolveAttentionState) => void): (() => void) => {
    const handler = (_event: unknown, state: AutoEvolveAttentionState): void => listener(state)
    ipcRenderer.on('autoEvolveCenter:attentionUpdated', handler)
    return () => ipcRenderer.removeListener('autoEvolveCenter:attentionUpdated', handler)
  },
  onNavigate: (listener: (target: AutoEvolveAttentionTarget) => void): (() => void) => {
    const handler = (_event: unknown, target: AutoEvolveAttentionTarget): void => listener(target)
    ipcRenderer.on('autoEvolveCenter:navigate', handler)
    return () => ipcRenderer.removeListener('autoEvolveCenter:navigate', handler)
  }
} satisfies PreloadApi['autoEvolveCenter']
