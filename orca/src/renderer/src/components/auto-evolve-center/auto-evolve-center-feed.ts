import { useEffect, useSyncExternalStore } from 'react'
import type {
  AutoEvolveCenterDiagnosticsContext,
  AutoEvolveCenterFeedMessage,
  AutoEvolveCenterPerfReport
} from '../../../../shared/auto-evolve-center-types'
import {
  createAutoEvolveCenterDiagnosticsContext,
  reportAutoEvolveCenterDiagnostics
} from './auto-evolve-center-diagnostics'
import { navigateToAutoEvolveCenter } from './auto-evolve-navigation'

/**
 * Renderer-side resident feed store (#392). The main-process feed is already
 * app-resident; this store makes the subscription app-resident *within* the
 * renderer too: the first subscriber (the shell-level resident hook) opens
 * the preload channel, every consumer — Auto Evolve page today, sidebar/overlay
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
  return useSyncExternalStore(subscribeAutoEvolveCenterFeed, getAutoEvolveCenterFeedMessage)
}

/**
 * App-resident subscription (#392): mounted once at the shell root so the
 * snapshot feed is live before Auto Evolve is ever opened, survives view switches
 * without restarting, and releases only when the shell itself unmounts.
 * Also owns the visibility-return refresh so a hidden-then-visible window
 * re-reads through the same coalesced channel.
 */
export function useAutoEvolveCenterFeedResident(): void {
  useAutoEvolveCenterFeedMessage()
  // OS notification clicks route through the same resident layer the removed
  // attention overlay owned (#692): one subscription for the app's lifetime.
  useEffect(() => {
    return centerApi()?.onNavigate?.((target) => {
      navigateToAutoEvolveCenter({
        view: target.view,
        decisionKey: target.decisionKey,
        activityStop:
          target.view === 'activity' && target.repo && target.poolId
            ? { repo: target.repo, poolId: target.poolId }
            : undefined
      })
    })
  }, [])
  useEffect(() => {
    if (centerApi()?.refreshFeed === undefined) {
      return
    }
    const onVisible = (): void => {
      if (document.visibilityState === 'visible') {
        void refreshAutoEvolveCenterFeed('visibility-refresh')
      }
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [])
}

const FEED_FEEDBACK_TIMEOUT_MS = 2_000
const FEED_FEEDBACK_POLL_MS = 25

function roundMs(value: number): number {
  return Math.round(value * 100) / 100
}

function trackFeedFeedback(
  context: AutoEvolveCenterDiagnosticsContext,
  started: number,
  clickToIpcMs: number,
  ipcMs: number,
  beforeVersion: number,
  outcome: AutoEvolveCenterPerfReport['outcome']
): void {
  const deadline = started + FEED_FEEDBACK_TIMEOUT_MS
  const poll = (): void => {
    const after = getAutoEvolveCenterFeedMessage()
    const now = performance.now()
    if ((after !== null && after.version > beforeVersion) || now >= deadline) {
      reportAutoEvolveCenterDiagnostics({
        ...context,
        action: 'snapshot',
        clickToIpcMs,
        ipcMs,
        clickToFeedbackMs: roundMs(now - started),
        outcome
      })
      return
    }
    window.setTimeout(poll, FEED_FEEDBACK_POLL_MS)
  }
  poll()
}

export async function refreshAutoEvolveCenterFeed(
  trigger: 'manual-refresh' | 'visibility-refresh' | 'feed-poll' = 'manual-refresh'
): Promise<boolean> {
  const api = centerApi()
  if (!api?.refreshFeed) {
    return false
  }
  const context = createAutoEvolveCenterDiagnosticsContext(trigger)
  const before = getAutoEvolveCenterFeedMessage()
  const beforeVersion = before?.version ?? 0
  const started = performance.now()
  const ipcStarted = performance.now()
  const clickToIpcMs = roundMs(ipcStarted - started)
  try {
    await api.refreshFeed(context)
  } catch {
    reportAutoEvolveCenterDiagnostics({
      ...context,
      action: 'snapshot',
      clickToIpcMs,
      ipcMs: roundMs(performance.now() - ipcStarted),
      clickToFeedbackMs: roundMs(performance.now() - started),
      outcome: 'error'
    })
    return false
  }
  const ipcMs = roundMs(performance.now() - ipcStarted)
  // A completed IPC call can still leave a failed read or a different runtime.
  const after = getAutoEvolveCenterFeedMessage()
  const ok =
    after?.status === 'ok' &&
    !after.stale &&
    after.snapshot !== null &&
    after.version > beforeVersion &&
    (!before || after.configVersion === before.configVersion)
  const outcome: AutoEvolveCenterPerfReport['outcome'] =
    after?.status === 'unconfigured' ? 'unconfigured' : ok ? 'ok' : 'error'
  trackFeedFeedback(context, started, clickToIpcMs, ipcMs, beforeVersion, outcome)
  return ok
}
