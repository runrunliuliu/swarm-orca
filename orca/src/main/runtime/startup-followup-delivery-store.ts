import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  writeDurableSecureJsonFile,
  hardenExistingSecureFile,
  isUnreadableError
} from '../../shared/secure-file'
import { getAppEnvironment, hasAppEnvironment } from '../../shared/app-environment'
import type { StartupFollowupDeliveryRecord } from './startup-followup-delivery'

// Durable copy of finished startup follow-up delivery records (issue #498).
// `StartupFollowupDeliveryRecords` is memory-only, so a runtime restart,
// upgrade or crash destroyed the record exactly when a stuck attempt needed
// it. Finished records are appended here — metadata only, never the prompt —
// and `terminal.startupFollowup` falls back to this file when memory is empty.
// Each entry is stamped with the producing runtimeId/appVersion so a record
// written by an older runtime stays attributable after the upgrade.

export type PersistedStartupFollowupDelivery = StartupFollowupDeliveryRecord & {
  runtimeId: string
  appVersion: string
  recordedAt: number
}

const MAX_ENTRIES = 512
const STORE_FILE_NAME = 'startup-followup-deliveries.json'

function isRecord(value: unknown): value is StartupFollowupDeliveryRecord {
  return (
    typeof value === 'object' &&
    value !== null &&
    'deliveryId' in value &&
    typeof value.deliveryId === 'string' &&
    value.deliveryId.length > 0 &&
    'handle' in value &&
    typeof value.handle === 'string' &&
    value.handle.length > 0 &&
    'outcome' in value &&
    typeof value.outcome === 'string' &&
    'startedAt' in value &&
    typeof value.startedAt === 'number' &&
    'waits' in value &&
    Array.isArray(value.waits)
  )
}

function isEntry(value: unknown): value is PersistedStartupFollowupDelivery {
  return (
    isRecord(value) &&
    typeof value.runtimeId === 'string' &&
    typeof value.appVersion === 'string' &&
    typeof value.recordedAt === 'number'
  )
}

function copy(record: PersistedStartupFollowupDelivery): PersistedStartupFollowupDelivery {
  return {
    ...record,
    waits: record.waits.map((wait) => ({ ...wait })),
    write: record.write ? { ...record.write } : null
  }
}

export class StartupFollowupDeliveryStore {
  private readonly path: string
  private entries: PersistedStartupFollowupDelivery[] = []
  private unreadable = false

  constructor(
    userDataPath: string,
    private readonly meta: { runtimeId: string; appVersion: string }
  ) {
    this.path = join(userDataPath, STORE_FILE_NAME)
    try {
      hardenExistingSecureFile(this.path)
      const value: unknown = JSON.parse(readFileSync(this.path, 'utf8'))
      if (Array.isArray(value)) {
        this.entries = value.filter(isEntry).slice(-MAX_ENTRIES)
      }
    } catch (error) {
      this.unreadable = isUnreadableError(error)
      // Missing history only costs the post-restart read; it never blocks a write.
    }
  }

  /** Persist one finished record. Metadata only — the record never carries prompt text. */
  record(record: StartupFollowupDeliveryRecord): void {
    const entry: PersistedStartupFollowupDelivery = {
      ...record,
      waits: record.waits.map((wait) => ({ ...wait })),
      write: record.write ? { ...record.write } : null,
      runtimeId: this.meta.runtimeId,
      appVersion: this.meta.appVersion,
      recordedAt: Date.now()
    }
    const next = [...this.entries, entry].slice(-MAX_ENTRIES)
    if (!this.unreadable) {
      // A persistence failure must never break the delivery path it observes.
      try {
        writeDurableSecureJsonFile(this.path, next)
      } catch (error) {
        console.warn('[startup-followup] failed to persist delivery record:', error)
      }
    }
    this.entries = next
  }

  latestForHandle(handle: string): PersistedStartupFollowupDelivery | null {
    for (let index = this.entries.length - 1; index >= 0; index--) {
      const entry = this.entries[index]
      if (entry.handle === handle && entry.finishedAt !== null) {
        return copy(entry)
      }
    }
    return null
  }

  forDelivery(deliveryId: string): PersistedStartupFollowupDelivery | null {
    for (let index = this.entries.length - 1; index >= 0; index--) {
      const entry = this.entries[index]
      if (entry.deliveryId === deliveryId) {
        return copy(entry)
      }
    }
    return null
  }
}

/**
 * Runtime-facing wrapper: lazily binds the store to the host's userData dir
 * (absent on hosts without an app environment) and stamps read records with
 * the producing runtime/app version. Persistence failures never reach the
 * delivery path they observe.
 */
export class StartupFollowupDeliveryJournal {
  private store: StartupFollowupDeliveryStore | null = null
  private resolved = false

  constructor(private readonly runtimeId: string) {}

  private storeInstance(): StartupFollowupDeliveryStore | null {
    if (!this.resolved) {
      this.resolved = true
      try {
        if (hasAppEnvironment()) {
          const environment = getAppEnvironment()
          this.store = new StartupFollowupDeliveryStore(environment.getPath('userData'), {
            runtimeId: this.runtimeId,
            appVersion: this.appVersion()
          })
        }
      } catch (error) {
        console.warn('[startup-followup] delivery record store unavailable:', error)
      }
    }
    return this.store
  }

  persist(record: StartupFollowupDeliveryRecord): void {
    try {
      this.storeInstance()?.record(record)
    } catch (error) {
      console.warn('[startup-followup] delivery record persistence failed:', error)
    }
  }

  latestForHandle(handle: string): PersistedStartupFollowupDelivery | null {
    return this.storeInstance()?.latestForHandle(handle) ?? null
  }

  /** Provenance stamp for a memory-held record read on this runtime. */
  stamp(record: StartupFollowupDeliveryRecord): StartupFollowupDeliveryRecord {
    return { ...record, runtimeId: this.runtimeId, appVersion: this.appVersion() }
  }

  private appVersion(): string {
    try {
      return hasAppEnvironment() ? getAppEnvironment().getVersion() : 'unknown'
    } catch {
      return 'unknown'
    }
  }
}
