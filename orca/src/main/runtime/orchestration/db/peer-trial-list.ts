import { OrchestrationError } from '../orchestration-error'
import type { OrchestrationDb } from './orchestration-db'
import { decodePeerTrialLaunchRow, type PeerTrialLaunchRecord } from './peer-trial-store'
import {
  PEER_TRIAL_LIST_DEFAULT_LIMIT,
  PEER_TRIAL_LIST_MAX_LIMIT
} from '../../../../shared/peer-trial'

/** One page of launch records, newest first. The cursor names the last row it returned. */
export type PeerTrialLaunchPage = {
  records: PeerTrialLaunchRecord[]
  nextCursor: string | null
}

type PeerTrialLaunchCursor = {
  createdAt: string
  launchId: string
}

function encodePeerTrialLaunchCursor(record: PeerTrialLaunchRecord): string {
  const cursor: PeerTrialLaunchCursor = {
    createdAt: record.createdAt,
    launchId: record.launchId
  }
  return Buffer.from(JSON.stringify(cursor)).toString('base64url')
}

function decodePeerTrialLaunchCursor(value: string): PeerTrialLaunchCursor {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'))
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      typeof (parsed as PeerTrialLaunchCursor).createdAt !== 'string' ||
      typeof (parsed as PeerTrialLaunchCursor).launchId !== 'string'
    ) {
      throw new Error('invalid cursor shape')
    }
    return parsed as PeerTrialLaunchCursor
  } catch {
    throw new OrchestrationError('cursor_invalid', 'The Peer trial list cursor is invalid.')
  }
}

/**
 * The host's Peer trial catalogue, newest first, as one bounded page.
 *
 * Ordered by `(created_at, launch_id)` so the cursor is total: two launches recorded in the same
 * millisecond still advance, and a retry starts from the row it was given rather than from a time.
 */
export function listPeerTrialLaunches(
  this: OrchestrationDb,
  params: { limit?: number; cursor?: string } = {}
): PeerTrialLaunchPage {
  const limit = Math.min(
    Math.max(1, params.limit ?? PEER_TRIAL_LIST_DEFAULT_LIMIT),
    PEER_TRIAL_LIST_MAX_LIMIT
  )
  const cursor = params.cursor ? decodePeerTrialLaunchCursor(params.cursor) : undefined
  const rows = (
    cursor
      ? this.db
          .prepare(
            `SELECT * FROM peer_trial_launches
              WHERE created_at < ? OR (created_at = ? AND launch_id < ?)
              ORDER BY created_at DESC, launch_id DESC
              LIMIT ?`
          )
          .all(cursor.createdAt, cursor.createdAt, cursor.launchId, limit + 1)
      : this.db
          .prepare(
            `SELECT * FROM peer_trial_launches
              ORDER BY created_at DESC, launch_id DESC
              LIMIT ?`
          )
          .all(limit + 1)
  ) as Record<string, unknown>[]
  const hasMore = rows.length > limit
  const pageRows = hasMore ? rows.slice(0, limit) : rows
  const records = pageRows.map((row) => decodePeerTrialLaunchRow(row))
  return {
    records,
    nextCursor: hasMore
      ? encodePeerTrialLaunchCursor(records.at(-1) as PeerTrialLaunchRecord)
      : null
  }
}

export type PeerTrialListMethods = {
  listPeerTrialLaunches: typeof listPeerTrialLaunches
}

export function attachPeerTrialListStore(ctor: { prototype: object }): void {
  Object.assign(ctor.prototype, { listPeerTrialLaunches })
}
