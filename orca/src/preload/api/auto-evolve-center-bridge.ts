import { ipcRenderer } from 'electron'
import {
  AUTO_EVOLVE_CENTER_FEED_CHANNEL,
  type AutoEvolveCenterFeedMessage,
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
  request: (request: AutoEvolveCenterRequest): Promise<AutoEvolveCenterResult> =>
    ipcRenderer.invoke('autoEvolveCenter:request', request),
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
  refreshFeed: (): Promise<void> => ipcRenderer.invoke('autoEvolveCenter:feed-refresh')
} satisfies PreloadApi['autoEvolveCenter']
