import type { PeerTrialSummary } from '../../../shared/peer-trial'
import type { PeerLaunchReceiptRecord } from '../../../shared/peer-launch-receipts'

/**
 * One trial as the Runs view can show it, from either authority it is allowed to read.
 *
 * - `host_list`: `orchestration.peerList` — a launch this host recorded, whoever started it. The
 *   response deliberately carries no host path.
 * - `local_receipt`: this device's own settings — the launch this window asked for, including the
 *   two directories it approved.
 *
 * Neither authority is live trial state. `peerStatus` remains the only projection the panels render
 * as state.
 */
export type PeerTrialEntry = {
  launchId: string
  planSha256: string
  trialId: string
  peers: number
  runs: number
  worktrees: number
  workerLimit: number
  boardEnabled: boolean
  /**
   * The launch record's own state, when an authority reported one. The local receipt does not carry
   * it, and it is not live trial state — `peerStatus` remains the only live projection.
   */
  recordedState: string | null
  evaluator: string | null
  /** The launch record's time; live facts still come from `peerStatus`. */
  recordedAt: string
  /** `null` when the host listed the launch: the server list carries no host path. */
  workingDir: string | null
  archiveDir: string | null
  source: 'host_list' | 'local_receipt'
}

export function entryFromSummary(summary: PeerTrialSummary): PeerTrialEntry {
  return {
    launchId: summary.launchId,
    planSha256: summary.planSha256,
    trialId: summary.trialId,
    peers: summary.counts.peers,
    runs: summary.counts.runs,
    worktrees: summary.counts.worktrees,
    workerLimit: summary.counts.workerLimit,
    boardEnabled: summary.boardEnabled,
    recordedState: summary.state,
    evaluator: summary.evaluator,
    recordedAt: summary.createdAt,
    workingDir: null,
    archiveDir: null,
    source: 'host_list'
  }
}

export function entryFromReceipt(receipt: PeerLaunchReceiptRecord): PeerTrialEntry {
  return {
    launchId: receipt.launchId,
    planSha256: receipt.planSha256,
    trialId: receipt.trialId,
    peers: receipt.peers,
    runs: receipt.runs,
    worktrees: receipt.worktrees,
    workerLimit: receipt.workerLimit,
    boardEnabled: receipt.boardEnabled,
    // The receipt only knows what this device asked for; it says nothing about launch state.
    recordedState: null,
    evaluator: receipt.evaluator,
    recordedAt: receipt.acceptedAt,
    workingDir: receipt.workingDir,
    archiveDir: receipt.archiveDir,
    source: 'local_receipt'
  }
}

/**
 * Merge the host catalogue with this device's receipts, deduplicated by `launchId`.
 *
 * The local receipt wins the duplicate: it is the same launch, and it additionally knows the
 * directories this device approved, while the host list is path-free by contract. Neither side is
 * trusted for state — both only say "this launch exists"; the panel reads `peerStatus` for the rest.
 *
 * Newest first, with `launchId` as the tie-break so two records with the same (or an absent)
 * timestamp still order deterministically.
 */
export function mergePeerTrialEntries(
  receipts: readonly PeerLaunchReceiptRecord[],
  summaries: readonly PeerTrialSummary[]
): PeerTrialEntry[] {
  const byLaunchId = new Map<string, PeerTrialEntry>()
  for (const summary of summaries) {
    if (!byLaunchId.has(summary.launchId)) {
      byLaunchId.set(summary.launchId, entryFromSummary(summary))
    }
  }
  for (const receipt of receipts) {
    const hostEntry = byLaunchId.get(receipt.launchId)
    byLaunchId.set(receipt.launchId, {
      ...entryFromReceipt(receipt),
      // The receipt wins the directories it knows, but it must not erase a state the host reported:
      // replacing it would turn a known recorded state back into "unknown".
      recordedState: hostEntry?.recordedState ?? null
    })
  }
  return [...byLaunchId.values()].sort(
    (left, right) =>
      right.recordedAt.localeCompare(left.recordedAt) || left.launchId.localeCompare(right.launchId)
  )
}
