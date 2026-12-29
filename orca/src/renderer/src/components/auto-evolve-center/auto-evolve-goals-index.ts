import { useSyncExternalStore } from 'react'
import type {
  AutoEvolveCenterDiagnosticsTrigger,
  AutoEvolveGoalsIndexEntry
} from '../../../../shared/auto-evolve-center-types'
import { requestAutoEvolveCenterWithDiagnostics } from './auto-evolve-center-diagnostics'

// Sidebar-visible goals index: one cheap `goals-index` request shared by every
// repo row, refreshed lazily and after each goals save. The full center
// snapshot (ledger scan included) never runs for the sidebar.
const POLL_INTERVAL_MS = 60_000

let entries: AutoEvolveGoalsIndexEntry[] | null = null
const EMPTY_ENTRIES: readonly AutoEvolveGoalsIndexEntry[] = []
let inflight: Promise<void> | null = null
let started = false
const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of listeners) {
    listener()
  }
}

async function fetchIndex(
  trigger: AutoEvolveCenterDiagnosticsTrigger
): Promise<void> {
  const api = window.api?.autoEvolveCenter
  if (!api) {
    entries = []
    emit()
    return
  }
  try {
    const result = await requestAutoEvolveCenterWithDiagnostics(
      { action: 'goals-index' },
      trigger
    )
    entries =
      result !== null && result.status === 'ok' && 'goalsIndex' in result ? result.goalsIndex : []
  } catch {
    // A failed poll keeps the last known index; the icon is advisory only.
    entries = entries ?? []
  }
  emit()
}

function requestIndex(
  trigger: AutoEvolveCenterDiagnosticsTrigger = 'page-action'
): void {
  if (inflight) {
    return
  }
  inflight = fetchIndex(trigger).finally(() => {
    inflight = null
  })
}

function ensureStarted(): void {
  if (started || typeof window === 'undefined') {
    return
  }
  started = true
  // Automatic fetches are background work, not user actions: they must not
  // pollute page-action latency diagnostics (#690).
  requestIndex('background-poll')
  window.setInterval(() => {
    if (document.visibilityState === 'visible') {
      requestIndex('background-poll')
    }
  }, POLL_INTERVAL_MS)
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  ensureStarted()
  return () => listeners.delete(listener)
}

function getSnapshot(): readonly AutoEvolveGoalsIndexEntry[] {
  // Stable reference is required: a fresh `[]` per call loops useSyncExternalStore.
  return entries ?? EMPTY_ENTRIES
}

/** Repo rows share one index; `null` entries mean "not loaded yet". */
export function useAutoEvolveGoalsIndex(): readonly AutoEvolveGoalsIndexEntry[] {
  return useSyncExternalStore(subscribe, getSnapshot, () => EMPTY_ENTRIES)
}

/** Called after a goals-save so repo icons pick up the new version at once. */
export function refreshAutoEvolveGoalsIndex(): void {
  requestIndex()
}

/** Repo-id tolerant match: the scheduler stores `id:<repoId>`-style ids while
 *  sidebar rows may carry the bare id (or vice versa). */
export function sameAutoEvolveRepo(a: string, b: string): boolean {
  const strip = (value: string): string => value.replace(/^id:/, '')
  return a === b || strip(a) === strip(b)
}

export function findAutoEvolveGoalsEntry(
  index: readonly AutoEvolveGoalsIndexEntry[],
  repoId: string
): AutoEvolveGoalsIndexEntry | undefined {
  return index.find((entry) => sameAutoEvolveRepo(entry.repo, repoId))
}
