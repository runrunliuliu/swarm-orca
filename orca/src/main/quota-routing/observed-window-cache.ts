import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { PoolWindowObservation } from '../../shared/agent-quota-routing-types'

export const OBSERVED_WINDOW_CACHE_FILENAME = 'agent-quota-window-cache.json'
export const DEFAULT_OBSERVED_WINDOW_STALE_MS = 24 * 60 * 60 * 1000

export type ObservedPoolWindowRecord = {
  observedAt: number
  primaryWindow: PoolWindowObservation | null
  secondaryWindow: PoolWindowObservation | null
  /** Per-slot proof that the window was recorded from ONE verified PTY source
   *  (ptyId + connection + provider session) resolved to THIS pool. Rescue
   *  priority requires every stored window to carry the same non-empty key;
   *  windows from different PTYs or sessions can never assemble a trusted
   *  pair, and records written before this field stay unattributed. */
  primarySource?: string
  secondarySource?: string
}

export type ObservedWindowUpdate = {
  primaryWindow?: PoolWindowObservation | null
  secondaryWindow?: PoolWindowObservation | null
}

type PersistedWindowCache = {
  schemaVersion: 1
  pools: Record<
    string,
    {
      observedAt: number
      primaryWindow: PoolWindowObservation | null
      secondaryWindow: PoolWindowObservation | null
    }
  >
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseWindow(raw: unknown): PoolWindowObservation | null {
  if (!isRecord(raw)) {
    return null
  }
  if (
    typeof raw.usedPercent !== 'number' ||
    !Number.isFinite(raw.usedPercent) ||
    typeof raw.windowMinutes !== 'number' ||
    !Number.isFinite(raw.windowMinutes) ||
    raw.windowMinutes <= 0
  ) {
    return null
  }
  const resetsAt =
    typeof raw.resetsAt === 'number' && Number.isFinite(raw.resetsAt) ? raw.resetsAt : null
  return {
    ...(typeof raw.observedAt === 'number' ? { observedAt: raw.observedAt } : {}),
    usedPercent: Math.min(100, Math.max(0, raw.usedPercent)),
    windowMinutes: raw.windowMinutes,
    resetsAt,
    ...(raw.provenance === 'explicit' || raw.provenance === 'summary'
      ? { provenance: raw.provenance }
      : {})
  }
}

function activeOrNull(
  window: PoolWindowObservation | null,
  now: number
): PoolWindowObservation | null {
  if (!window) {
    return null
  }
  if (window.resetsAt !== null && window.resetsAt <= now) {
    return null
  }
  return window
}

// Trust rank for slot replacement: an explicitly labelled window always beats
// an unlabelled summary, and sourced (verified PTY) evidence beats unsourced
// within the same label kind. Lower-ranked incoming observations never
// displace a better-trusted slot, so they cannot refresh its timestamp either.
function slotRank(
  window: PoolWindowObservation,
  source: string | undefined
): number {
  return (window.provenance === 'summary' ? 0 : 2) + (source !== undefined ? 1 : 0)
}

export class ObservedWindowCache {
  private readonly filePath: string
  private readonly entries = new Map<string, ObservedPoolWindowRecord>()

  constructor(userDataDir: string) {
    this.filePath = join(userDataDir, OBSERVED_WINDOW_CACHE_FILENAME)
    this.loadFromDisk()
  }

  private loadFromDisk(): void {
    let rawText: string
    try {
      rawText = readFileSync(this.filePath, 'utf-8')
    } catch {
      return
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(rawText)
    } catch {
      return
    }
    if (!isRecord(parsed) || parsed.schemaVersion !== 1 || !isRecord(parsed.pools)) {
      return
    }
    for (const [poolId, entry] of Object.entries(parsed.pools)) {
      if (!isRecord(entry) || typeof entry.observedAt !== 'number') {
        continue
      }
      const primaryWindow = parseWindow(entry.primaryWindow)
      const secondaryWindow = parseWindow(entry.secondaryWindow)
      if (!primaryWindow && !secondaryWindow) {
        continue
      }
      // Source keys are memory-only: a reloaded record can inform scoring but
      // never regains rescue-level attribution.
      this.entries.set(poolId, {
        observedAt: entry.observedAt,
        primaryWindow,
        secondaryWindow
      })
    }
  }

  private saveToDisk(): void {
    const pools: PersistedWindowCache['pools'] = {}
    for (const [poolId, record] of this.entries.entries()) {
      // Source keys stay memory-only and are never persisted.
      pools[poolId] = {
        observedAt: record.observedAt,
        primaryWindow: record.primaryWindow,
        secondaryWindow: record.secondaryWindow
      }
    }
    const payload: PersistedWindowCache = { schemaVersion: 1, pools }
    try {
      mkdirSync(dirname(this.filePath), { recursive: true })
      const tmpPath = `${this.filePath}.tmp.${process.pid}`
      writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf-8')
      renameSync(tmpPath, this.filePath)
    } catch {
      // Fail-open: never block routing or terminal output if cache persistence fails.
    }
  }

  getActiveRecord(poolId: string, now = Date.now()): ObservedPoolWindowRecord | null {
    const record = this.entries.get(poolId)
    if (!record) {
      return null
    }
    const primaryWindow = activeOrNull(record.primaryWindow, now)
    const secondaryWindow = activeOrNull(record.secondaryWindow, now)
    if (!primaryWindow && !secondaryWindow) {
      this.entries.delete(poolId)
      return null
    }
    return {
      observedAt: record.observedAt,
      primaryWindow,
      secondaryWindow,
      ...(primaryWindow !== null && typeof record.primarySource === 'string'
        ? { primarySource: record.primarySource }
        : {}),
      ...(secondaryWindow !== null && typeof record.secondarySource === 'string'
        ? { secondarySource: record.secondarySource }
        : {})
    }
  }

  record(
    poolId: string,
    update: ObservedWindowUpdate,
    now = Date.now(),
    sourceKey?: string
  ): void {
    const existing = this.getActiveRecord(poolId, now)
    // Rank and storage must agree on what "sourced" means: an empty key is not.
    const incomingSource = sourceKey !== undefined && sourceKey !== '' ? sourceKey : undefined
    const mergeSlot = (
      key: 'primaryWindow' | 'secondaryWindow'
    ): {
      window: PoolWindowObservation | null
      source: string | undefined
      changed: boolean
    } => {
      const sourceKeyName = key === 'primaryWindow' ? 'primarySource' : 'secondarySource'
      const currentWindow = existing?.[key] ?? null
      const currentSource = existing?.[sourceKeyName]
      const incoming = update[key]
      if (incoming === undefined) {
        return { window: currentWindow, source: currentSource, changed: false }
      }
      if (incoming === null) {
        return {
          window: null,
          source: undefined,
          changed: currentWindow !== null || currentSource !== undefined
        }
      }
      if (
        currentWindow !== null &&
        slotRank(currentWindow, currentSource) > slotRank(incoming, incomingSource)
      ) {
        return { window: currentWindow, source: currentSource, changed: false }
      }
      return {
        window: { ...incoming, observedAt: now },
        source: incomingSource,
        changed: true
      }
    }
    const primary = mergeSlot('primaryWindow')
    const secondary = mergeSlot('secondaryWindow')
    if (!primary.changed && !secondary.changed) {
      return
    }
    if (!primary.window && !secondary.window) {
      this.entries.delete(poolId)
      this.saveToDisk()
      return
    }
    this.entries.set(poolId, {
      observedAt: now,
      primaryWindow: primary.window,
      secondaryWindow: secondary.window,
      ...(primary.source !== undefined ? { primarySource: primary.source } : {}),
      ...(secondary.source !== undefined ? { secondarySource: secondary.source } : {})
    })
    this.saveToDisk()
  }

  clear(poolId: string): void {
    if (this.entries.delete(poolId)) {
      this.saveToDisk()
    }
  }
}
