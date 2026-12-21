import { useEffect, useSyncExternalStore } from 'react'
import type { AutoEvolveCenterFeedMessage } from '../../../../shared/auto-evolve-center-types'

/**
 * Renderer-side resident feed store (#392). The main-process feed is already
 * app-resident; this store makes the subscription app-resident *within* the
 * renderer too: the first subscriber (the shell-level resident hook) opens
 * the preload channel, every consumer — Tasks page today, sidebar/overlay
 * later — reads the same latest message, and the last unsubscribe releases
 * it. Page switches never restart the subscription because consumers only
 * attach to the store.
 *
 * The store keeps the hook's defensive version check: a push that is not
 * newer than the last applied one cannot regress shared state even if a
 * buggy peer ever sent one.
 */

let message: AutoEvolveCenterFeedMessage | null = null
let lastVersion = 0
let release: (() => void) | null = null
const listeners = new Set<() => void>()

function centerApi(): NonNullable<Window['api']>['autoEvolveCenter'] | undefined {
  return window.api?.autoEvolveCenter
}

function ensureFeed(): void {
  if (release !== null) {
    return
  }
  const subscribeFeed = centerApi()?.subscribeFeed
  if (!subscribeFeed) {
    return
  }
  release = subscribeFeed((next) => {
    if (next.version <= lastVersion) {
      return
    }
    lastVersion = next.version
    message = next
    for (const listener of listeners) {
      listener()
    }
  })
}

export function subscribeAutoEvolveCenterFeed(listener: () => void): () => void {
  listeners.add(listener)
  ensureFeed()
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0 && release !== null) {
      release()
      release = null
      message = null
      lastVersion = 0
    }
  }
}

export function getAutoEvolveCenterFeedMessage(): AutoEvolveCenterFeedMessage | null {
  return message
}

/** Latest shared feed message for any consumer; null before the first push. */
export function useAutoEvolveCenterFeedMessage(): AutoEvolveCenterFeedMessage | null {
  return useSyncExternalStore(
    subscribeAutoEvolveCenterFeed,
    getAutoEvolveCenterFeedMessage
  )
}

/**
 * App-resident subscription (#392): mounted once at the shell root so the
 * snapshot feed is live before Tasks is ever opened, survives view switches
 * without restarting, and releases only when the shell itself unmounts.
 * Also owns the visibility-return refresh so a hidden-then-visible window
 * re-reads through the same coalesced channel.
 */
export function useAutoEvolveCenterFeedResident(): void {
  useAutoEvolveCenterFeedMessage()
  useEffect(() => {
    const refreshFeed = centerApi()?.refreshFeed
    if (!refreshFeed) {
      return
    }
    const onVisible = (): void => {
      if (document.visibilityState === 'visible') {
        void refreshFeed()
      }
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [])
}

export async function refreshAutoEvolveCenterFeed(): Promise<boolean> {
  const api = centerApi()
  if (!api?.refreshFeed) {
    return false
  }
  const before = getAutoEvolveCenterFeedMessage()
  try {
    await api.refreshFeed()
  } catch {
    return false
  }
  // A completed IPC call can still leave a failed read or a different runtime.
  const after = getAutoEvolveCenterFeedMessage()
  return (
    after?.status === 'ok' &&
    !after.stale &&
    after.snapshot !== null &&
    after.version > (before?.version ?? 0) &&
    (!before || after.configVersion === before.configVersion)
  )
}
