import { z } from 'zod'
import type { OrchestrationDb } from './orchestration-db'
import type { ControllerLaunchRegistration } from '../../../../shared/controller-launch'

const hostScopeSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('local'), hostId: z.string().min(1) }),
  z.object({ kind: z.literal('ssh'), targetId: z.string().min(1) }),
  z.object({ kind: z.literal('wsl'), hostId: z.string().min(1), distro: z.string().min(1) })
])

// Every field is part of the recovery tuple, so a record that cannot be read back exactly is not
// an authorization at all: it is a refusal, never a default.
const registrationSchema = z.object({
  paneKey: z.string().min(1).max(512),
  worktreeId: z.string().min(1).max(512),
  incarnationId: z.string().min(1).max(256),
  // sha256 hex. A second digest format would be a second identity scheme.
  launchTokenHash: z.string().regex(/^[0-9a-f]{64}$/),
  hostScope: hostScopeSchema
})

const rowSchema = z.object({
  pane_key: z.string(),
  worktree_id: z.string(),
  incarnation_id: z.string(),
  launch_token_hash: z.string(),
  host_scope: z.string()
})

/**
 * Record (or replace) the controller launch registration for a pane.
 *
 * Replace, not reject: a pane whose previous controller incarnation is gone is owned by whatever
 * live PTY is registered on it now, and that terminal mints its own secret. Retaining the old row
 * would leave an authorization nobody can present.
 */
export function recordControllerLaunchRegistration(
  this: OrchestrationDb,
  registration: ControllerLaunchRegistration
): void {
  const parsed = registrationSchema.parse(registration)
  this.db
    .prepare(
      `INSERT INTO controller_terminal_authorizations (
         pane_key, worktree_id, incarnation_id, launch_token_hash, host_scope, registered_at
       ) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(pane_key) DO UPDATE SET
         worktree_id = excluded.worktree_id,
         incarnation_id = excluded.incarnation_id,
         launch_token_hash = excluded.launch_token_hash,
         host_scope = excluded.host_scope,
         registered_at = excluded.registered_at`
    )
    .run(
      parsed.paneKey,
      parsed.worktreeId,
      parsed.incarnationId,
      parsed.launchTokenHash,
      JSON.stringify(parsed.hostScope),
      Date.now()
    )
}

export function readControllerLaunchRegistration(
  this: OrchestrationDb,
  paneKey: string
): ControllerLaunchRegistration | null {
  let row: unknown
  try {
    row = this.db
      .prepare('SELECT * FROM controller_terminal_authorizations WHERE pane_key = ?')
      .get(paneKey)
  } catch (error) {
    // Why: a continuity snapshot sealed before this table existed is restored read-only and is
    // never re-migrated. "This snapshot predates controller launch" is a fact about that file, not
    // a corrupt record; the live PTY cannot have a registration in a database that never had one.
    if (isMissingControllerTable(error)) {
      return null
    }
    throw error
  }
  if (!row) {
    return null
  }
  const parsed = rowSchema.parse(row)
  return {
    paneKey: parsed.pane_key,
    worktreeId: parsed.worktree_id,
    incarnationId: parsed.incarnation_id,
    launchTokenHash: parsed.launch_token_hash,
    hostScope: hostScopeSchema.parse(JSON.parse(parsed.host_scope))
  }
}

/** Retire the registration with its terminal; a reused pane mints a fresh one. */
export function deleteControllerLaunchRegistration(
  this: OrchestrationDb,
  paneKey: string,
  incarnationId?: string
): void {
  try {
    if (incarnationId === undefined) {
      this.db
        .prepare('DELETE FROM controller_terminal_authorizations WHERE pane_key = ?')
        .run(paneKey)
      return
    }
    // Why the incarnation: two runtimes share one database file, and retiring the old PTY must not
    // erase the record a replacement terminal already wrote on the same pane.
    this.db
      .prepare(
        'DELETE FROM controller_terminal_authorizations WHERE pane_key = ? AND incarnation_id = ?'
      )
      .run(paneKey, incarnationId)
  } catch (error) {
    // Pre-controller continuity snapshots have no registration to retire.
    if (!isMissingControllerTable(error)) {
      throw error
    }
  }
}

function isMissingControllerTable(error: unknown): boolean {
  return (
    error instanceof Error &&
    /no such table: (?:main\.)?controller_terminal_authorizations\b/.test(error.message)
  )
}

export type ControllerLaunchRegistrationMethods = {
  recordControllerLaunchRegistration: typeof recordControllerLaunchRegistration
  readControllerLaunchRegistration: typeof readControllerLaunchRegistration
  deleteControllerLaunchRegistration: typeof deleteControllerLaunchRegistration
}

export function attachControllerLaunchRegistration(ctor: { prototype: object }): void {
  Object.assign(ctor.prototype, {
    recordControllerLaunchRegistration,
    readControllerLaunchRegistration,
    deleteControllerLaunchRegistration
  })
}
