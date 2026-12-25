import { useSyncExternalStore } from 'react'
import type { TerminalTab } from '../../../../shared/terminal-tab-types'
import type { TuiAgent } from '../../../../shared/tui-agent'
import type {
  PoolRuntimeSnapshot,
  RankedCandidate
} from '../../../../shared/agent-quota-routing-types'
import type { BotLaunchTarget } from './bot-launch-target'

export type BotTabLaunchInfo = {
  agent: TuiAgent
  /** Applied model override; null means the agent default. */
  model: string | null
  tier: 'heavy' | 'standard' | 'default'
  poolId: string | null
  candidateId: string | null
  candidate: RankedCandidate | null
  pool: PoolRuntimeSnapshot | null
  degradedReason: string | null
}

const launchInfoByTabId = new Map<string, BotTabLaunchInfo>()
const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of listeners) {
    listener()
  }
}

export function launchInfoForTarget(target: BotLaunchTarget): BotTabLaunchInfo | null {
  if (target.kind === 'recommended') {
    return {
      agent: target.agent,
      model: target.model,
      tier: target.tier,
      poolId: target.poolId,
      candidateId: target.candidateId,
      candidate: target.candidate,
      pool: target.pool,
      degradedReason: target.degradedReason
    }
  }
  if (target.kind === 'agent') {
    return {
      agent: target.agent,
      model: null,
      tier: 'default',
      poolId: null,
      candidateId: null,
      candidate: null,
      pool: null,
      degradedReason: null
    }
  }
  return null
}

export function recordBotTabLaunchInfo(tabId: string, info: BotTabLaunchInfo | null): void {
  if (info) {
    launchInfoByTabId.set(tabId, info)
  } else {
    launchInfoByTabId.delete(tabId)
  }
  emit()
}

export function getBotTabLaunchInfo(tabId: string): BotTabLaunchInfo | null {
  return launchInfoByTabId.get(tabId) ?? null
}

export function clearBotTabLaunchInfo(tabId: string): void {
  if (launchInfoByTabId.delete(tabId)) {
    emit()
  }
}

export function resetBotTabLaunchInfoForTests(): void {
  launchInfoByTabId.clear()
  tabSnapshotsByTabId.clear()
  emit()
}

// v1.0 has no task binding yet, so the pre-restart snapshot is the tab's launch
// metadata; the v1.1 task layer extends this with task.json state.
export type BotTabSnapshot = {
  tabId: string
  title: string | null
  launchAgent: TuiAgent | null
  launchInfo: BotTabLaunchInfo | null
  capturedAt: number
}

const tabSnapshotsByTabId = new Map<string, BotTabSnapshot>()
const MAX_TAB_SNAPSHOTS = 50

export function captureBotTabSnapshot(tab: TerminalTab): BotTabSnapshot {
  const snapshot: BotTabSnapshot = {
    tabId: tab.id,
    title: tab.customTitle ?? tab.title ?? null,
    launchAgent: tab.launchAgent ?? null,
    launchInfo: launchInfoByTabId.get(tab.id) ?? null,
    capturedAt: Date.now()
  }
  tabSnapshotsByTabId.delete(tab.id)
  tabSnapshotsByTabId.set(tab.id, snapshot)
  while (tabSnapshotsByTabId.size > MAX_TAB_SNAPSHOTS) {
    const oldest = tabSnapshotsByTabId.keys().next().value
    if (oldest === undefined) {
      break
    }
    tabSnapshotsByTabId.delete(oldest)
  }
  return snapshot
}

export function getBotTabSnapshot(tabId: string): BotTabSnapshot | null {
  return tabSnapshotsByTabId.get(tabId) ?? null
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function useBotTabLaunchInfo(tabId: string | null): BotTabLaunchInfo | null {
  return useSyncExternalStore(
    subscribe,
    () => (tabId ? (launchInfoByTabId.get(tabId) ?? null) : null),
    () => null
  )
}
