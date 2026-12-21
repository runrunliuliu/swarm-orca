import path from 'node:path'
import { app, BrowserWindow, ipcMain, Notification } from 'electron'
import {
  executeAutoEvolveCenterRequest,
  parseAutoEvolveCenterRequest,
  type AutoEvolveCenterRuntimeContext
} from '../auto-evolve-center/service'
import {
  executeAutoEvolveLiveRequest,
  parseAutoEvolveLiveRequest
} from '../auto-evolve-center/live-config'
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
export function registerAutoEvolveCenterHandlers(
  runtime?: AutoEvolveCenterRuntimeContext,
  store?: Store
): void {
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

  ipcMain.removeHandler('autoEvolveCenter:request')
  ipcMain.handle('autoEvolveCenter:request', async (_event, request: unknown) => {
    const result = await executeAutoEvolveCenterRequest(
      parseAutoEvolveCenterRequest(request),
      process.env,
      userDataDir,
      runtime
    )
    if (result.status === 'ok' && 'snapshot' in result) {
      attention.ingestSnapshot(result.snapshot)
    }
    return result
  })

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
    if (typeof key !== 'string' || !key.trim() || typeof delayMs !== 'number' || !Number.isFinite(delayMs)) {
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
