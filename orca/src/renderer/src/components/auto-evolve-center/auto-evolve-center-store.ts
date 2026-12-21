import { useSyncExternalStore } from 'react'
import type {
  AutoEvolveCenterRequest,
  AutoEvolveCenterResult,
  AutoEvolveCenterSnapshot
} from '../../../../shared/auto-evolve-center-types'

const POLL_INTERVAL_MS = 15_000
const CLOCK_TICK_MS = 5_000

export type AutoEvolveCenterStatus = 'loading' | 'ready' | 'unconfigured' | 'error'

export type AutoEvolveCenterStoreState = {
  status: AutoEvolveCenterStatus
  snapshot: AutoEvolveCenterSnapshot | null
  error: string | null
  now: number
}

type CenterApi = NonNullable<Window['api']>['autoEvolveCenter']

const INITIAL_SERVER_STATE: AutoEvolveCenterStoreState = {
  status: 'loading',
  snapshot: null,
  error: null,
  now: 0
}

let state: AutoEvolveCenterStoreState = {
  status: 'loading',
  snapshot: null,
  error: null,
  now: Date.now()
}

let activeApi: CenterApi | undefined
let inflightRefresh: Promise<AutoEvolveCenterSnapshot | null> | null = null
let latestRefreshId = 0
let pollTimer: number | null = null
let clockTimer: number | null = null
let visibilityListenerAttached = false
let requestGeneration = 0
const listeners = new Set<() => void>()

export function getAutoEvolveCenterApi(): CenterApi | undefined {
  return typeof window !== 'undefined' ? window.api?.autoEvolveCenter : undefined
}

export async function callAutoEvolveCenter(
  request: AutoEvolveCenterRequest
): Promise<AutoEvolveCenterResult | null> {
  const api = getAutoEvolveCenterApi()
  if (!api) {
    return null
  }
  return api.request(request)
}

function emit(): void {
  for (const listener of listeners) {
    listener()
  }
}

function setState(next: AutoEvolveCenterStoreState): void {
  state = next
  emit()
}

function stopBackgroundLoops(): void {
  if (typeof window !== 'undefined') {
    if (pollTimer !== null) {
      window.clearInterval(pollTimer)
      pollTimer = null
    }
    if (clockTimer !== null) {
      window.clearInterval(clockTimer)
      clockTimer = null
    }
  }
  if (visibilityListenerAttached && typeof document !== 'undefined') {
    document.removeEventListener('visibilitychange', handleVisibilityChange)
    visibilityListenerAttached = false
  }
}

function handleVisibilityChange(): void {
  if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
    void refreshAutoEvolveCenterSnapshot()
  }
}

function startBackgroundLoops(): void {
  if (typeof window === 'undefined' || state.status === 'unconfigured') {
    return
  }
  if (pollTimer === null) {
    pollTimer = window.setInterval(() => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        void refreshAutoEvolveCenterSnapshot()
      }
    }, POLL_INTERVAL_MS)
  }
  if (clockTimer === null) {
    clockTimer = window.setInterval(() => {
      setState({ ...state, now: Date.now() })
    }, CLOCK_TICK_MS)
  }
  if (!visibilityListenerAttached && typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', handleVisibilityChange)
    visibilityListenerAttached = true
  }
}

export function applyAutoEvolveCenterResult(result: AutoEvolveCenterResult | null): boolean {
  if (result === null || result.status === 'unconfigured' || !('snapshot' in result)) {
    stopBackgroundLoops()
    setState({
      ...state,
      status: 'unconfigured',
      snapshot: null,
      now: Date.now()
    })
    return false
  }
  setState({
    status: 'ready',
    snapshot: result.snapshot,
    error: null,
    now: Date.now()
  })
  if (listeners.size > 0) {
    startBackgroundLoops()
  }
  return true
}

export function applyAutoEvolveCenterError(message: string): void {
  setState({
    ...state,
    error: message,
    now: Date.now()
  })
}

export async function refreshAutoEvolveCenterSnapshot(options?: {
  force?: boolean
}): Promise<AutoEvolveCenterSnapshot | null> {
  if (inflightRefresh && !options?.force) {
    return inflightRefresh
  }
  const generation = requestGeneration
  const refreshId = ++latestRefreshId
  const promise = (async () => {
    try {
      const result = await callAutoEvolveCenter({ action: 'snapshot' })
      if (generation !== requestGeneration || refreshId !== latestRefreshId) {
        return null
      }
      const applied = applyAutoEvolveCenterResult(result)
      return applied ? state.snapshot : null
    } catch (cause) {
      if (generation !== requestGeneration || refreshId !== latestRefreshId) {
        return null
      }
      setState({
        ...state,
        status: 'error',
        error: cause instanceof Error ? cause.message : String(cause),
        now: Date.now()
      })
      return null
    }
  })()
  const tracked: Promise<AutoEvolveCenterSnapshot | null> = promise.finally(() => {
    if (inflightRefresh === tracked) {
      inflightRefresh = null
    }
  })
  inflightRefresh = tracked
  return tracked
}

export function resetAutoEvolveCenterStore(): void {
  requestGeneration += 1
  latestRefreshId += 1
  stopBackgroundLoops()
  inflightRefresh = null
  activeApi = getAutoEvolveCenterApi()
  state = {
    status: 'loading',
    snapshot: null,
    error: null,
    now: Date.now()
  }
}

function ensureStarted(): void {
  const currentApi = getAutoEvolveCenterApi()
  if (currentApi !== activeApi) {
    resetAutoEvolveCenterStore()
  }
  if (!currentApi) {
    if (state.status !== 'unconfigured') {
      applyAutoEvolveCenterResult(null)
    }
    return
  }
  if (state.status !== 'unconfigured') {
    startBackgroundLoops()
    if (state.status === 'loading') {
      void refreshAutoEvolveCenterSnapshot()
    }
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  ensureStarted()
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0) {
      resetAutoEvolveCenterStore()
    }
  }
}

function getSnapshot(): AutoEvolveCenterStoreState {
  return state
}

/** Shared live snapshot for sidebar signals, popovers, and the Auto Evolve center. */
export function useAutoEvolveCenterSnapshot(): AutoEvolveCenterStoreState {
  return useSyncExternalStore(subscribe, getSnapshot, () => INITIAL_SERVER_STATE)
}
