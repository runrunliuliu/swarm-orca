import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { lockSync } from 'proper-lockfile'
import { writeFileDurableSync, durableWriteTempPath } from '../durable-file-write'
import {
  parseOwnershipGuardrails,
  parseOwnershipSessionRecord
} from './compute-ownership-schema'
import type {
  ComputeGuardrails,
  ComputeSession,
  ComputeSessionState
} from '../../shared/compute-types'

export type ComputeSessionOwner = {
  worktreeId?: string
  runId?: string
  taskId?: string
  hostId?: string
}

export type ComputeOwnershipRecord = {
  /** Platform-unified id `${provider}:${providerSessionId}`. */
  sessionId: string
  provider: string
  providerSessionId: string
  tier?: string
  state: ComputeSessionState
  owner?: ComputeSessionOwner
  createdAt: string
  lastActivityAt?: string
  keepAlive?: boolean
  released: boolean
  releasedAt?: string
}

export type ComputeOwnershipFile = {
  version: 1
  sessions: Record<string, ComputeOwnershipRecord>
  guardrails?: ComputeGuardrails
}

export function computeOwnershipRecord(
  session: ComputeSession,
  owner: ComputeSessionOwner | undefined
): ComputeOwnershipRecord {
  return {
    sessionId: session.id,
    provider: session.provider,
    providerSessionId: session.providerSessionId,
    tier: session.tier || undefined,
    state: session.state,
    owner,
    createdAt: session.createdAt,
    lastActivityAt: session.lastActivityAt,
    keepAlive: session.keepAlive,
    released: false
  }
}

export function computeStateDir(homeDir: string = homedir()): string {
  return join(homeDir, '.orca', 'compute')
}

export function computeOwnershipPath(homeDir: string = homedir()): string {
  return join(computeStateDir(homeDir), 'ownership.json')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Read-modify-write store for `~/.orca/compute/ownership.json`. Writes are
 * atomic+durable. The file is shared by every `compute mcp` process on the
 * host, so mutations re-read under a cross-process lock and a corrupt file
 * fails closed: silently dropping records would bypass concurrency and
 * budget guardrails.
 */
export class ComputeOwnershipCorruptError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ComputeOwnershipCorruptError'
  }
}

export class ComputeOwnershipStore {
  private data: ComputeOwnershipFile

  constructor(private readonly filePath: string) {
    this.data = this.read()
  }

  private read(): ComputeOwnershipFile {
    const empty: ComputeOwnershipFile = { version: 1, sessions: {} }
    if (!existsSync(this.filePath)) {
      return empty
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(this.filePath, 'utf-8'))
    } catch (error) {
      throw new ComputeOwnershipCorruptError(
        `cannot parse ${this.filePath}: ${error instanceof Error ? error.message : String(error)}`
      )
    }
    if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.sessions)) {
      throw new ComputeOwnershipCorruptError(
        `${this.filePath} has an unsupported shape; refusing to guess at active sessions`
      )
    }
    const sessions: Record<string, ComputeOwnershipRecord> = {}
    for (const [key, value] of Object.entries(parsed.sessions)) {
      const record = parseOwnershipSessionRecord(value)
      if (!record) {
        throw new ComputeOwnershipCorruptError(
          `${this.filePath} contains a malformed session record at '${key}'`
        )
      }
      sessions[key] = record
    }
    let guardrails: ComputeGuardrails | undefined
    if (parsed.guardrails !== undefined) {
      const parsedGuardrails = parseOwnershipGuardrails(parsed.guardrails)
      if (!parsedGuardrails) {
        throw new ComputeOwnershipCorruptError(
          `${this.filePath} has a malformed guardrails block`
        )
      }
      guardrails = parsedGuardrails
    }
    return { version: 1, sessions, guardrails }
  }

  private persist(): void {
    mkdirSync(dirname(this.filePath), { recursive: true })
    writeFileDurableSync(
      durableWriteTempPath(this.filePath),
      this.filePath,
      `${JSON.stringify(this.data, null, 2)}\n`
    )
  }

  /**
   * Locked read-modify-write: several `compute mcp` processes can hold this
   * store at once, so a mutation re-reads under the lock instead of trusting
   * this instance's cached copy. `fn` sees the fresh on-disk state and may
   * throw (e.g. a guardrail violation) without anything being persisted.
   * Reads stay lock-free — writes are atomic renames, so a reader can never
   * see a torn file.
   */
  transact<T>(fn: (data: ComputeOwnershipFile) => { value: T; changed?: boolean }): T {
    mkdirSync(dirname(this.filePath), { recursive: true })
    const release = lockSync(this.filePath, {
      realpath: false,
      stale: 30_000,
      update: 10_000
    })
    try {
      this.data = this.read()
      const result = fn(this.data)
      if (result.changed) {
        this.persist()
      }
      return result.value
    } finally {
      release()
    }
  }

  private mutate(mutator: (data: ComputeOwnershipFile) => void): void {
    this.transact((data) => {
      mutator(data)
      return { value: undefined, changed: true }
    })
  }

  /** Re-read the file; writes are atomic renames so unlocked reads never see a torn file. */
  reload(): void {
    this.data = this.read()
  }

  get(sessionId: string): ComputeOwnershipRecord | undefined {
    this.reload()
    return this.data.sessions[sessionId]
  }

  list(): ComputeOwnershipRecord[] {
    this.reload()
    return Object.values(this.data.sessions)
  }

  /** Active = allocated and not yet released; failed `down` keeps it active. */
  listActive(): ComputeOwnershipRecord[] {
    return this.list().filter((record) => !record.released)
  }

  upsert(record: ComputeOwnershipRecord): void {
    this.mutate((data) => {
      data.sessions[record.sessionId] = record
    })
  }

  markReleased(sessionId: string, releasedAt: string): void {
    this.mutate((data) => {
      const record = data.sessions[sessionId]
      if (!record) {
        return
      }
      record.released = true
      record.releasedAt = releasedAt
      record.state = 'stopped'
    })
  }

  /**
   * Refresh state/activity for a live record. Runs under the lock and only
   * touches records that are still active, so a concurrent `down` release is
   * never resurrected by a stale read-modify-write.
   */
  markActivity(
    sessionId: string,
    patch: { state?: ComputeSessionState; lastActivityAt?: string }
  ): void {
    this.mutate((data) => {
      const record = data.sessions[sessionId]
      if (!record || record.released) {
        return
      }
      if (patch.state) {
        record.state = patch.state
      }
      if (patch.lastActivityAt) {
        record.lastActivityAt = patch.lastActivityAt
      }
    })
  }

  getGuardrails(): ComputeGuardrails | undefined {
    this.reload()
    return this.data.guardrails
  }

  setGuardrails(guardrails: ComputeGuardrails | undefined): void {
    this.mutate((data) => {
      data.guardrails = guardrails
    })
  }
}
