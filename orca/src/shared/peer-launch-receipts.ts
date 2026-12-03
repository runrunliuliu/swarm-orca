import type { PeerLaunchProfileIssue } from './peer-trial-launch-profile'
import type { PeerTrialErrorCode } from './orchestration-peer-codes'

/**
 * The launch receipts the composer keeps so the Runs view can reopen a trial after a restart.
 *
 * This is not a second status store: it records only what the caller itself asked for (plan hash,
 * counts, directories) at the moment `orchestration.peerLaunch` accepted it. Every live fact — state,
 * scheduler, quiescence, usage — is read back through `peerStatus` and never cached here. The list is
 * bounded and deduplicated by `launchId`, so a replay (same idempotency key → same launch) cannot
 * grow it.
 */
export type PeerLaunchReceiptRecord = {
  launchId: string
  planSha256: string
  trialId: string
  workingDir: string
  archiveDir: string
  peers: number
  runs: number
  worktrees: number
  workerLimit: number
  boardEnabled: boolean
  evaluator: string | null
  /** The bridge's acceptance time; the trial's own observed facts come from `peerStatus`. */
  acceptedAt: string
  profileId: string
}

export const PEER_LAUNCH_RECEIPT_LIMIT = 20

export function upsertPeerLaunchReceipt(
  existing: readonly PeerLaunchReceiptRecord[] | undefined,
  record: PeerLaunchReceiptRecord,
  limit = PEER_LAUNCH_RECEIPT_LIMIT
): PeerLaunchReceiptRecord[] {
  const kept = (existing ?? []).filter((entry) => entry.launchId !== record.launchId)
  return [record, ...kept].slice(0, limit)
}

/** Tolerate a hand-edited or older settings file: a record without an id cannot be opened. */
export function readPeerLaunchReceipts(value: unknown): PeerLaunchReceiptRecord[] {
  if (!Array.isArray(value)) {
    return []
  }
  const receipts: PeerLaunchReceiptRecord[] = []
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null) {
      continue
    }
    const record = entry as Record<string, unknown>
    if (typeof record.launchId !== 'string' || record.launchId.length === 0) {
      continue
    }
    receipts.push({
      launchId: record.launchId,
      planSha256: typeof record.planSha256 === 'string' ? record.planSha256 : '',
      trialId: typeof record.trialId === 'string' ? record.trialId : '',
      workingDir: typeof record.workingDir === 'string' ? record.workingDir : '',
      archiveDir: typeof record.archiveDir === 'string' ? record.archiveDir : '',
      peers: typeof record.peers === 'number' ? record.peers : 0,
      runs: typeof record.runs === 'number' ? record.runs : 0,
      worktrees: typeof record.worktrees === 'number' ? record.worktrees : 0,
      workerLimit: typeof record.workerLimit === 'number' ? record.workerLimit : 0,
      boardEnabled: record.boardEnabled === true,
      evaluator: typeof record.evaluator === 'string' ? record.evaluator : null,
      acceptedAt: typeof record.acceptedAt === 'string' ? record.acceptedAt : '',
      profileId: typeof record.profileId === 'string' ? record.profileId : ''
    })
  }
  return receipts.slice(0, PEER_LAUNCH_RECEIPT_LIMIT)
}

/**
 * The composer's own block codes plus every native `orchestration.peer.v1` refusal. A native refusal
 * keeps its own code (`peer_plan_hash_mismatch`, `peer_launch_exists`, …) so a caller can branch on
 * it instead of reading prose; `launch_failed` is the replay of a launch whose spawn already failed.
 */
export type PeerLaunchBlockCode =
  | 'profile_not_configured'
  | 'profile_unreadable'
  | 'profile_invalid'
  | 'remote_host_unsupported'
  | 'capability_missing'
  | 'selection_invalid'
  | 'launch_failed'
  | PeerTrialErrorCode

/** A blocking problem the composer must show instead of a launch button. */
export type PeerLaunchBlock = {
  /** Stable code so the renderer copy and the tests can name one state. */
  code: PeerLaunchBlockCode
  message: string
  issues?: PeerLaunchProfileIssue[]
  missing?: string[]
}
