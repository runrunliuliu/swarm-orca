import { z } from 'zod'
import { isEquivalentPaneKey } from '../pane-key-match'
import type { OrchestrationDb } from '../orchestration-db'
import {
  adjudicateWorkerTerminalClaim,
  takeoverRetainedReason,
  workerTerminalSurfaceFromEffects,
  type WorkerTerminalClaimSource,
  type WorkerTerminalSurface
} from '../../worker-terminal-ownership'

type TakeoverCandidate = {
  id: string
  owner_dispatch_id: string
  pane_key: string
  surface: WorkerTerminalSurface
}

// Why a schema rather than a cast: the two statements below spell their own column list, and a
// receipt that names the wrong row is worse than one that throws. Parsing once per claim keeps the
// read honest when a column is renamed or a future writer adds one.
const TakeoverCandidateRow = z.object({
  id: z.string(),
  owner_dispatch_id: z.string(),
  pane_key: z.string(),
  terminal_handle: z.string(),
  effects: z.string().nullable()
})

/** What the caller knows about the claim's own evidence; see `WorkerTerminalClaimSource`. */
export type WorkerTerminalTakeoverClaimEvidence = {
  claimSource?: WorkerTerminalClaimSource
}

// Real user input durably relinquishes orchestration ownership.
//
// Two facts decide whether a claim may fence a terminal, and only one of them comes from this
// table (issue #69):
//
// - The claim's own provenance. First-hand evidence that a pane is mounted and taking keystrokes
//   outranks the creation snapshot — a terminal `worker-start` never made discoverable becomes a real
//   takeover the moment a user adopts it (`orca terminal focus`) and types. Two things carry that
//   evidence: a pane key the renderer named, and a paired phone's report on its authenticated
//   connection while main still resolves the handle to a live pane (a phone only ever holds handles).
//   Discarding either claim silently closed a pane a human was typing in.
// - The creation snapshot, for claims that carry no such evidence. A claim main merely
//   reverse-resolved from the public `terminal` handle says nothing about a pane, so on an
//   undiscoverable surface it is recorded as `background_surface` evidence and release keeps its
//   authority (the terminal really closes, and no receipt reports it as `user_takeover`).
export function markWorkerTerminalUserOwned(
  this: OrchestrationDb,
  paneKey: string,
  claim: WorkerTerminalTakeoverClaimEvidence = {}
): number {
  this.db.exec('BEGIN IMMEDIATE')
  try {
    // The owner's creation-time effect list rides along so the surface verdict is one read, not a
    // second query per candidate inside the transaction.
    const candidatesFor = (exactPaneKey: boolean): TakeoverCandidate[] =>
      TakeoverCandidateRow.array()
        .parse(
          this.db
            .prepare(
              `SELECT r.id, r.owner_dispatch_id, r.pane_key, r.terminal_handle,
                    (SELECT w.effects FROM worker_dispatches w
                      WHERE w.dispatch_id = r.owner_dispatch_id) AS effects
               FROM worker_terminal_resources r
              WHERE r.ownership_state = 'owned'
                AND r.release_state IN ('not_requested', 'retained', 'requested')
                ${exactPaneKey ? 'AND r.pane_key = ?' : 'AND r.pane_key IS NOT NULL'}
                AND NOT EXISTS (
                  SELECT 1 FROM worker_dispatches w
                   WHERE w.dispatch_id = r.owner_dispatch_id AND w.state = 'stopping'
                )`
            )
            .all(...(exactPaneKey ? [paneKey] : []))
        )
        .map((row) => ({
          id: row.id,
          owner_dispatch_id: row.owner_dispatch_id,
          pane_key: row.pane_key,
          surface: workerTerminalSurfaceFromEffects(row.effects, row.terminal_handle)
        }))
    const exact = candidatesFor(true)
    const candidates =
      exact.length > 0
        ? exact
        : candidatesFor(false).filter((candidate) =>
            isEquivalentPaneKey(candidate.pane_key, paneKey)
          )
    const update = this.db.prepare(
      `UPDATE worker_terminal_resources
       SET ownership_state = 'user_owned', release_state = 'retained',
           retained_reason = ?, updated_at = datetime('now')
       WHERE id = ? AND ownership_state = 'owned'
         AND release_state IN ('not_requested', 'retained', 'requested')
         AND NOT EXISTS (
           SELECT 1 FROM worker_dispatches w
            WHERE w.dispatch_id = owner_dispatch_id AND w.state = 'stopping'
         )`
    )
    // Evidence only: ownership and release intent stay exactly as they were, so a settled
    // Dispatch's `worker-release` still reaches the close instead of returning `retained` forever.
    //
    // It also writes on `requested` rows, because that is where a claim used to disappear without a
    // trace: release was already in flight, the row kept no reason, and the receipt could not tell
    // the caller that a claim had arrived and been discounted. It never overwrites an explicit
    // retention (`user_requested`) or a release verdict (`identity_unproven`).
    const noteBackgroundSurface = this.db.prepare(
      `UPDATE worker_terminal_resources
       SET retained_reason = 'background_surface', updated_at = datetime('now')
       WHERE id = ? AND ownership_state = 'owned'
         AND release_state IN ('not_requested', 'requested')
         AND (retained_reason IS NULL OR retained_reason = 'background_surface')`
    )
    let changed = 0
    for (const candidate of candidates) {
      const verdict = adjudicateWorkerTerminalClaim({
        surface: candidate.surface,
        claimSource: claim.claimSource
      })
      if (verdict === 'background_surface') {
        noteBackgroundSurface.run(candidate.id)
        continue
      }
      // The label keeps the surface fact on the row: an ordinary takeover, or one that had to beat
      // a creation snapshot claiming no pane existed.
      const result = Number(
        update.run(takeoverRetainedReason(candidate.surface), candidate.id).changes
      )
      if (result > 0) {
        this.db
          .prepare('DELETE FROM worker_terminal_archives WHERE dispatch_id = ?')
          .run(candidate.owner_dispatch_id)
        changed += result
      }
    }
    this.db.exec('COMMIT')
    return changed
  } catch (error) {
    this.db.exec('ROLLBACK')
    throw error
  }
}
