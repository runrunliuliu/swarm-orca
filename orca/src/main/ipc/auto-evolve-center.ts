import { app, ipcMain } from 'electron'
import {
  executeAutoEvolveCenterRequest,
  parseAutoEvolveCenterRequest,
  resolveAutoEvolveCenterConfig,
  type AutoEvolveCenterRuntimeContext
} from '../auto-evolve-center/service'
import { AutoEvolveCenterSnapshotFeed } from '../auto-evolve-center/snapshot-feed'
import {
  executeAutoEvolveLiveRequest,
  parseAutoEvolveLiveRequest
} from '../auto-evolve-center/live-config'
import {
  AUTO_EVOLVE_CENTER_FEED_CHANNEL,
  type AutoEvolveCenterFeedMessage
} from '../../shared/auto-evolve-center-types'

export { AUTO_EVOLVE_CENTER_FEED_CHANNEL }

// Single channel for the whole center: the request union is small, and one
// entry point keeps the action whitelist in exactly one place.
export function registerAutoEvolveCenterHandlers(runtime?: AutoEvolveCenterRuntimeContext): void {
  const feed = new AutoEvolveCenterSnapshotFeed({
    fetchSnapshot: async () => {
      const configVersion = feedConfigVersion()
      const result = await executeAutoEvolveCenterRequest(
        { action: 'snapshot' },
        process.env,
        app.getPath('userData'),
        runtime
      )
      return { result, configVersion }
    },
    configVersion: feedConfigVersion
  })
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
  ipcMain.handle('autoEvolveCenter:feed-refresh', () => feed.refresh())

  ipcMain.handle('autoEvolveCenter:request', async (_event, request: unknown) => {
    // The operation binds the config it was issued under: if the runtime is
    // replaced mid-flight its returned snapshot is foreign state, and the
    // feed drops it instead of rolling windows back.
    const issuedConfigVersion = feedConfigVersion()
    const result = await executeAutoEvolveCenterRequest(
      parseAutoEvolveCenterRequest(request),
      process.env,
      app.getPath('userData'),
      runtime
    )
    // Every snapshot-bearing result is the post-operation truth: fold it
    // into the shared feed so all windows re-base without their own re-read.
    feed.applyResult(result, issuedConfigVersion)
    return result
  })
  ipcMain.handle('autoEvolveCenter:live', (_event, request: unknown) => {
    return executeAutoEvolveLiveRequest(
      parseAutoEvolveLiveRequest(request),
      process.env,
      app.getPath('userData')
    )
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
