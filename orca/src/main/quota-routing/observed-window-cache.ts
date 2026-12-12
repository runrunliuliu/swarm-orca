import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { PoolWindowObservation } from '../../shared/agent-quota-routing-types'

export const OBSERVED_WINDOW_CACHE_FILENAME = 'agent-quota-window-cache.json'
export const DEFAULT_OBSERVED_WINDOW_STALE_MS = 24 * 60 * 60 * 1000

export type ObservedPoolWindowRecord = {
  observedAt: number
  primaryWindow: PoolWindowObservation | null
  secondaryWindow: PoolWindowObservation | null
}

export type ObservedWindowUpdate = {
  primaryWindow?: PoolWindowObservation | null
  secondaryWindow?: PoolWindowObservation | null
}

type PersistedWindowCache = {
  schemaVersion: 1
  pools: Record<string, ObservedPoolWindowRecord>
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
    resetsAt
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
      this.entries.set(poolId, {
        observedAt: entry.observedAt,
        primaryWindow,
        secondaryWindow
      })
    }
  }

  private saveToDisk(): void {
    const pools: Record<string, ObservedPoolWindowRecord> = {}
    for (const [poolId, record] of this.entries.entries()) {
      pools[poolId] = record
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
      secondaryWindow
    }
  }

  record(poolId: string, update: ObservedWindowUpdate, now = Date.now()): void {
    const existing = this.getActiveRecord(poolId, now)
    const merge = (key: keyof ObservedWindowUpdate): PoolWindowObservation | null => {
      const window = update[key]
      if (window === undefined) {
        return existing?.[key] ?? null
      }
      return window && { ...window, observedAt: now }
    }
    const nextPrimary = merge('primaryWindow')
    const nextSecondary = merge('secondaryWindow')
    if (!nextPrimary && !nextSecondary) {
      this.entries.delete(poolId)
      this.saveToDisk()
      return
    }
    this.entries.set(poolId, {
      observedAt: now,
      primaryWindow: nextPrimary,
      secondaryWindow: nextSecondary
    })
    this.saveToDisk()
  }

  clear(poolId: string): void {
    if (this.entries.delete(poolId)) {
      this.saveToDisk()
    }
  }
}
