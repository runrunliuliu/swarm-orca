import { useSyncExternalStore } from 'react'
import {
  getAutoEvolveCenterFeedMessage,
  subscribeAutoEvolveCenterFeed
} from './auto-evolve-center-feed'
import {
  summarizeAutoEvolveAttention,
  type AutoEvolveAttentionSummary
} from './auto-evolve-sidebar-attention'

const listeners = new Set<() => void>()
let timer: number | undefined
let release: (() => void) | undefined
let summary: AutoEvolveAttentionSummary | null = null

function update(): void {
  const snapshot = getAutoEvolveCenterFeedMessage()?.snapshot
  summary = snapshot ? summarizeAutoEvolveAttention(snapshot, Date.now()) : null
  if (snapshot && timer === undefined) {
    timer = window.setInterval(update, 5_000)
  } else if (!snapshot) {
    window.clearInterval(timer)
    timer = undefined
  }
  for (const notify of listeners) {
    notify()
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  if (!release) {
    release = subscribeAutoEvolveCenterFeed(update)
    update()
  }
  return () => {
    listeners.delete(listener)
    if (!listeners.size) {
      release?.()
      release = undefined
      window.clearInterval(timer)
      timer = undefined
      summary = null
    }
  }
}

const getSummary = (): AutoEvolveAttentionSummary | null => summary

/** Share one projection of the resident feed across all sidebar and task rows. */
export function useSidebarAttention(): AutoEvolveAttentionSummary | null {
  return useSyncExternalStore(subscribe, getSummary, () => null)
}
