import path from 'node:path'
import { app, BrowserWindow, ipcMain, Notification } from 'electron'
import {
  executeAutoEvolveCenterRequest,
  disposeAutoEvolveCenterWorker,
  parseAutoEvolveCenterRequest,
  resolveAutoEvolveCenterConfig,
  type AutoEvolveCenterRuntimeContext
} from '../auto-evolve-center/service'
import { AutoEvolveCenterSnapshotFeed } from '../auto-evolve-center/snapshot-feed'
import {
  appendAutoEvolveCenterDiagnostic,
  parseAutoEvolveCenterDiagnosticsContext,
  parseAutoEvolveCenterPerfReport
} from '../auto-evolve-center/diagnostics'
import {
  executeAutoEvolveLiveRequest,
  parseAutoEvolveLiveRequest
} from '../auto-evolve-center/live-config'
import {
  AUTO_EVOLVE_CENTER_FEED_CHANNEL,
  type AutoEvolveCenterFeedMessage,
  type AutoEvolveCenterSnapshot
} from '../../shared/auto-evolve-center-types'
import {
  AUTO_EVOLVE_ATTENTION_FILENAME,
  AutoEvolveAttentionCoordinator,
  type SystemNotificationDeliveryResult,
  type SystemNotificationPayload
} from '../auto-evolve-center/attention'
import type { Store } from '../persistence'
import { readNotificationAuthorizationStatus } from './notification-authorization-status'
import { retainNotificationUntilRelease } from './native-notification-lifecycle'
import { safelyRevealWindow } from '../window/focus-existing-window'
import { isBackgroundLaunch } from '../window/foreground-activation-policy'
import { getTrustedUIRendererWindow } from './ui'

export { AUTO_EVOLVE_CENTER_FEED_CHANNEL }

async function deliverAutoEvolveSystemNotification(
  payload: SystemNotificationPayload
): Promise<SystemNotificationDeliveryResult> {
  if (!Notification.isSupported()) {
    return { delivered: false, permissionBlocked: true }
  }
  if (process.platform === 'darwin') {
    const auth = await readNotificationAuthorizationStatus()
    if (auth === 'denied' || auth === 'not-determined') {
      return { delivered: false, permissionBlocked: true }
    }
  }
  const notification = new Notification({
    title: payload.title,
    body: payload.body
  })
  let clickHandler: (() => void) | null = null
  const release = retainNotificationUntilRelease(notification, () => {
    if (clickHandler) {
      notification.removeListener('click', clickHandler)
      clickHandler = null
    }
  })
  clickHandler = () => {
    release()
    const win =
      getTrustedUIRendererWindow() ??
      BrowserWindow.getAllWindows().find((item) => !item.isDestroyed())
    if (!win || win.isDestroyed()) {
      return
    }
    if (process.platform === 'darwin' && !isBackgroundLaunch()) {
      app.focus({ steal: true })
    }
    safelyRevealWindow(win)
    win.webContents.send('autoEvolveCenter:navigate', payload.target)
  }
  notification.on('click', clickHandler)
  notification.show()
  return { delivered: true }
}

// Single channel for the whole center: the request union is small, and one
// entry point keeps the action whitelist in exactly one place.
let activeSnapshotFeed: AutoEvolveCenterSnapshotFeed | null = null

/** Read-only snapshot for the BOT briefing aggregator: one coalesced feed
 *  refresh (the same `snapshot` action subscribers poll), then the latest
 *  state. Never subscribes, so it cannot start the 15 s poll by itself. */
export async function getAutoEvolveCenterBriefingSnapshot(): Promise<AutoEvolveCenterSnapshot | null> {
  const feed = activeSnapshotFeed
  if (!feed) {
    return null
  }
  await feed.refresh()
  return feed.currentMessage().snapshot
}

export function registerAutoEvolveCenterHandlers(
  runtime?: AutoEvolveCenterRuntimeContext,
  store?: Store
): void {
  app.once('will-quit', disposeAutoEvolveCenterWorker)
  const userDataDir = app.getPath('userData')
  const attention = new AutoEvolveAttentionCoordinator({
    storagePath: path.join(userDataDir, AUTO_EVOLVE_ATTENTION_FILENAME),
    isNotificationsEnabled: () => store?.getSettings().notifications.enabled ?? true,
    deliverSystemNotification: deliverAutoEvolveSystemNotification,
    onStateChange: (state) => {
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) {
          win.webContents.send('autoEvolveCenter:attentionUpdated', state)
        }
      }
    }
  })
  const feed = new AutoEvolveCenterSnapshotFeed({
    fetchSnapshot: async (diagnostics) => {
      const configVersion = feedConfigVersion()
      const result = await executeAutoEvolveCenterRequest(
        { action: 'snapshot' },
        process.env,
        userDataDir,
        runtime,
        diagnostics
      )
      // Feed-polled snapshots are the attention coordinator's freshness source
      // (#690): the overlay no longer issues its own snapshot requests. A
      // result from a superseded runtime is foreign state and is not ingested.
      if (
        result.status === 'ok' &&
        'snapshot' in result &&
        feedConfigVersion() === configVersion
      ) {
        attention.ingestSnapshot(result.snapshot)
      }
      return { result, configVersion }
    },
    configVersion: feedConfigVersion,
    reportDiagnostics: (record) =>
      appendAutoEvolveCenterDiagnostic(userDataDir, {
        type: 'auto-evolve-center.feed',
        ...record
      })
  })
  activeSnapshotFeed = feed
  const subscriptions = new Map<
    number,
    { refs: number; release: () => void; onDestroyed: () => void }
  >()

  ipcMain.on('autoEvolveCenter:feed-subscribe', (event) => {
    const sender = event.sender
    const existing = subscriptions.get(sender.id)
    if (existing) {
      // A renderer reload creates a fresh preload context without sending
      // feed-unsubscribe. Replace the stale subscription so the new context
      // gets the current state and the old refcount cannot leak.
      sender.removeListener('destroyed', existing.onDestroyed)
      existing.release()
      subscriptions.delete(sender.id)
    }
    const release = feed.subscribe((message: AutoEvolveCenterFeedMessage) => {
      if (!sender.isDestroyed()) {
        sender.send(AUTO_EVOLVE_CENTER_FEED_CHANNEL, message)
      }
    })
    const onDestroyed = (): void => {
      subscriptions.delete(sender.id)
      release()
    }
    sender.once('destroyed', onDestroyed)
    subscriptions.set(sender.id, {
      refs: 1,
      release,
      onDestroyed
    })
  })
  ipcMain.on('autoEvolveCenter:feed-unsubscribe', (event) => {
    const subscription = subscriptions.get(event.sender.id)
    if (!subscription) {
      return
    }
    subscription.refs -= 1
    if (subscription.refs <= 0) {
      subscriptions.delete(event.sender.id)
      event.sender.removeListener('destroyed', subscription.onDestroyed)
      subscription.release()
    }
  })
  ipcMain.handle('autoEvolveCenter:feed-refresh', (_event, diagnostics: unknown) =>
    feed.refresh(parseAutoEvolveCenterDiagnosticsContext(diagnostics) ?? undefined)
  )

  ipcMain.removeHandler('autoEvolveCenter:diagnostics')
  ipcMain.handle('autoEvolveCenter:diagnostics', (_event, report: unknown) => {
    const parsed = parseAutoEvolveCenterPerfReport(report)
    if (parsed) {
      appendAutoEvolveCenterDiagnostic(userDataDir, {
        type: 'auto-evolve-center.perf',
        source: 'renderer',
        ...parsed
      })
    }
    return true
  })

  ipcMain.removeHandler('autoEvolveCenter:request')
  ipcMain.handle(
    'autoEvolveCenter:request',
    async (_event, request: unknown, diagnostics: unknown) => {
      // The operation binds the config it was issued under: if the runtime is
      // replaced mid-flight its returned snapshot is foreign state, and the
      // feed drops it instead of rolling windows back.
      const issuedConfigVersion = feedConfigVersion()
      const result = await executeAutoEvolveCenterRequest(
        parseAutoEvolveCenterRequest(request),
        process.env,
        userDataDir,
        runtime,
        parseAutoEvolveCenterDiagnosticsContext(diagnostics) ?? undefined
      )
      // Every snapshot-bearing result is the post-operation truth: fold it
      // into the shared feed so all windows re-base without their own re-read.
      feed.applyResult(result, issuedConfigVersion)
      if (result.status === 'ok' && 'snapshot' in result) {
        attention.ingestSnapshot(result.snapshot)
      }
      return result
    }
  )

  ipcMain.removeHandler('autoEvolveCenter:live')
  ipcMain.handle('autoEvolveCenter:live', (_event, request: unknown) => {
    return executeAutoEvolveLiveRequest(
      parseAutoEvolveLiveRequest(request),
      process.env,
      userDataDir
    )
  })

  ipcMain.removeHandler('autoEvolveCenter:attentionState')
  ipcMain.handle('autoEvolveCenter:attentionState', () => attention.getState())

  ipcMain.removeHandler('autoEvolveCenter:attentionSnooze')
  ipcMain.handle('autoEvolveCenter:attentionSnooze', (_event, key: unknown, delayMs: unknown) => {
    if (
      typeof key !== 'string' ||
      !key.trim() ||
      typeof delayMs !== 'number' ||
      !Number.isFinite(delayMs)
    ) {
      throw new Error('auto_evolve_center: invalid snooze request')
    }
    return attention.snooze(key, delayMs)
  })

  ipcMain.removeHandler('autoEvolveCenter:attentionDismiss')
  ipcMain.handle('autoEvolveCenter:attentionDismiss', (_event, key: unknown) => {
    if (typeof key !== 'string' || !key.trim()) {
      throw new Error('auto_evolve_center: invalid dismiss request')
    }
    return attention.dismiss(key)
  })
}

function feedConfigVersion(): string {
  try {
    const config = resolveAutoEvolveCenterConfig(process.env, app.getPath('userData'))
    return config
      ? JSON.stringify([
          config.scriptPath,
          config.stateDirs,
          config.tickLogPath ?? null,
          config.launchFile ?? null
        ])
      : ''
  } catch {
    return 'invalid'
  }
}
