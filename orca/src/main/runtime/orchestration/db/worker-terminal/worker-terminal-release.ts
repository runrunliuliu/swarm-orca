import {
  decideWorkerTerminalRelease,
  takeoverClaimIsUserReachable,
  WORKER_SETTLED_STATES,
  WORKER_TERMINAL_RELEASABLE_ROW_SQL,
  workerTerminalSurfaceFromEffects
} from '../../worker-terminal-ownership'
import type {
  WorkerTerminalArchiveStatus,
  WorkerTerminalResourceRow,
  WorkerTerminalRetainedReason
} from '../../worker-terminal-ownership'
import { OrchestrationError } from '../../orchestration-error'
import { parseWorkerTerminalPriorOwnerIds } from '../pane-key-match'
import type { OrchestrationDb } from '../orchestration-db'

/**
 * The runtime lookups the request stage may consult about a pane that is mounted *right now*.
 *
 * Structural, and both members optional, because this is the SQL layer: it holds no runtime handle
 * of its own, so the caller that owns one passes what it has and a caller that has nothing (a test,
 * a backfill, an older embedder) keeps every existing verdict. `getLiveTerminalPaneKey` is
 * preferred because it is liveness-gated — it answers only while that exact pane is still backed by
 * a connected PTY — so a handle whose tab was closed cannot keep a row fenced forever.
 */
export type WorkerTerminalMountedPaneSource = {
  getLiveTerminalPaneKey?(handle: string): string | null | undefined
  getTerminalPaneKey?(handle: string): string | null | undefined
}

function mountedPaneKey(
  source: WorkerTerminalMountedPaneSource | undefined,
  terminalHandle: string
): string | null {
  if (!source) {
    return null
  }
  // A liveness-gated lookup that answers null is a verdict ("no connected PTY backs this pane"),
  // not a missing lookup, so it must not fall back to the looser one and resurrect a closed tab.
  if (typeof source.getLiveTerminalPaneKey === 'function') {
    return source.getLiveTerminalPaneKey(terminalHandle) ?? null
  }
  if (typeof source.getTerminalPaneKey === 'function') {
    return source.getTerminalPaneKey(terminalHandle) ?? null
  }
  return null
}

export function requestWorkerTerminalRelease(
  this: OrchestrationDb,
  dispatchId: string,
  // W11 probe D: a legacy row that a real keystroke is still driving was corrected to disposable
  // and then closed, because the request stage only ever looked at the creation-time snapshot. The
  // snapshot says nobody *could* have been at that terminal; a pane mounted on the handle now is a
  // direct counter-example, so it has to be asked before the claim is corrected, not after.
  mountedPane?: WorkerTerminalMountedPaneSource
):
  | { disposition: 'requested'; resource: WorkerTerminalResourceRow }
  | { disposition: 'already_released'; resource: WorkerTerminalResourceRow }
  | {
      disposition: 'retained'
      resource: WorkerTerminalResourceRow | null
      reason: WorkerTerminalRetainedReason
    } {
  this.db.exec('BEGIN IMMEDIATE')
  try {
    const dispatch = this.getDispatchContextById(dispatchId)
    const worker = this.getWorkerDispatch(dispatchId)
    if (!dispatch) {
      throw new OrchestrationError('dispatch_not_found', `Dispatch ${dispatchId} was not found.`)
    }
    if (!worker) {
      if (!['completed', 'failed', 'circuit_broken'].includes(dispatch.status)) {
        throw new OrchestrationError(
          'dispatch_inactive',
          `Dispatch ${dispatchId} is ${dispatch.status}; only a settled dispatch can release.`
        )
      }
      this.db.exec('COMMIT')
      return { disposition: 'retained', resource: null, reason: 'no_owned_resource' }
    }
    if (!WORKER_SETTLED_STATES.includes(worker.state)) {
      // Why: release is post-completion cleanup only; recording intent for an unsettled or
      // uncertain worker would let recovery close a terminal the coordinator never reviewed.
      throw new OrchestrationError(
        'dispatch_inactive',
        `Dispatch ${dispatchId} is ${worker.state}; only a settled worker can release. Use worker-stop to cancel an active worker.`
      )
    }
    let resource = this.getWorkerTerminalResourceByOwner(dispatchId)
    if (!resource) {
      const transferred = this.getWorkerTerminalResourceFormerlyOwnedBy(dispatchId)
      this.db.exec('COMMIT')
      return transferred
        ? { disposition: 'retained', resource: transferred, reason: 'ownership_transferred' }
        : { disposition: 'retained', resource: null, reason: 'no_owned_resource' }
    }
    const decision = decideWorkerTerminalRelease(resource)
    if (decision.action === 'already_released') {
      this.db.exec('COMMIT')
      return { disposition: 'already_released', resource }
    }
    if (worker.state === 'stopped' || worker.state === 'abandoned') {
      // A separate reason, not `identity_unproven`: this worker state is final, so no release path
      // can retire the row and the advice must not promise a retry that can never succeed (W11 §4).
      this.db.exec('COMMIT')
      return { disposition: 'retained', resource, reason: 'worker_state_unproven' }
    }
    if (decision.action === 'retained') {
      // A `user_owned` fence normally ends the request here, which is why a claim no human could
      // have made fenced its terminal for good: `release_state` never left `retained`, so the close
      // below was unreachable and every retry returned the same receipt (issue #69). Correcting the
      // claim — never the state machine — is what re-opens the close, and only when `worker-start`'s
      // own record says this terminal was never placed on a surface a user could reach.
      const correction = this.downgradeUnreachableWorkerTerminalTakeover(resource, mountedPane)
      if (correction.action === 'refused') {
        this.db.exec('COMMIT')
        if (correction.cause !== 'pane_mounted') {
          return { disposition: 'retained', resource, reason: decision.reason }
        }
        // Nothing is corrected and nothing is closed: a pane is mounted on this handle, so the
        // recorded claim is the true fact and the creation snapshot is the stale one. `pane_mounted`
        // is a *receipt* reason for exactly this state — a takeover claim a mounted pane still
        // backs — and deliberately not a row label: `confirmMountedPaneTakeover` below records the
        // narrower durable fact (`user_takeover`) and ownership never moves. Persisting it would put
        // the row outside the `{NULL, user_takeover}` allow-list, so a later request — by then the
        // pane is gone, which is exactly the case this receipt tells the caller how to reach — could
        // never correct the claim. The reason's recovery text is executable (`close that pane
        // yourself, or let its process exit`), which is the difference between a retained receipt
        // and a promise the server can never keep.
        return {
          disposition: 'retained',
          resource: confirmMountedPaneTakeover(this, resource),
          reason: 'pane_mounted'
        }
      }
      resource = correction.resource
    }
    if (resource.release_state === 'retained' && resource.retained_reason === 'user_requested') {
      this.db.prepare('DELETE FROM worker_terminal_archives WHERE dispatch_id = ?').run(dispatchId)
    }
    this.db
      .prepare(
        `UPDATE worker_terminal_resources
         SET release_state = CASE
               WHEN release_state = 'releasing' THEN 'releasing'
               ELSE 'requested'
             END,
             retained_reason = NULL,
             release_requested_at = COALESCE(release_requested_at, datetime('now')),
             release_error = NULL, updated_at = datetime('now')
         WHERE id = ? AND ${WORKER_TERMINAL_RELEASABLE_ROW_SQL}`
      )
      .run(resource.id)
    this.db.exec('COMMIT')
    return {
      disposition: 'requested',
      resource: this.getWorkerTerminalResource(resource.id) as WorkerTerminalResourceRow
    }
  } catch (error) {
    this.db.exec('ROLLBACK')
    throw error
  }
}

// Why a separate entry point and not a relaxation of the release decision table: the table is
// about what may close a terminal *now*, and it is right that `user_owned` may not. What is wrong
// is the recorded claim itself, and the correction has to be provable from durable evidence rather
// than inferred from a receipt — so it reads the same `worker_dispatches.effects` field the creation
// step wrote and that the takeover writer now consults, and it leaves every other row (a real
// keystroke, a plain off-screen spawn a desktop or phone may drive, a row with no effect list)
// exactly as fenced as it was.
//
// The corrected row keeps `background_surface` as its recorded reason until the request clears it,
// so an abort between the downgrade and the close still reports the surface rather than a takeover.
// After that the proof of what happened is the released row plus the untouched effect list this
// function read.

/**
 * Why a recorded takeover claim must keep its fence. Reported rather than collapsed into one `null`
 * so the receipt can name the fact it actually holds: "a pane is mounted on this terminal" and
 * "the snapshot never said a user could not be there" are different answers, and the caller's
 * recovery text differs with them (issue #69 R4).
 */
export type WorkerTerminalTakeoverCorrectionRefusal =
  // A pane is mounted on this handle right now, so the recorded claim is the true fact.
  | 'pane_mounted'
  // The creation record says a user could reach that surface, so the claim is not a bad claim.
  | 'surface_reachable'
  // The owning Dispatch is not settled, so there is no post-completion cleanup to authorize this.
  | 'dispatch_unsettled'
  // The row already left `not_requested`/`retained`: a close may already have happened.
  | 'release_committed'
  // Ownership or label says this row is not a takeover claim, so there is nothing to correct.
  | 'no_recorded_claim'

export type WorkerTerminalTakeoverCorrectionResult =
  | { action: 'corrected'; resource: WorkerTerminalResourceRow }
  | { action: 'refused'; cause: WorkerTerminalTakeoverCorrectionRefusal }

export function downgradeUnreachableWorkerTerminalTakeover(
  this: OrchestrationDb,
  resource: WorkerTerminalResourceRow,
  mountedPane?: WorkerTerminalMountedPaneSource
): WorkerTerminalTakeoverCorrectionResult {
  if (resource.ownership_state !== 'user_owned') {
    return { action: 'refused', cause: 'no_recorded_claim' }
  }
  // Why the narrower predicate: only a row that never entered the close path may be reclaimed.
  // `releasing` and `unknown` mean a close may already have happened, and rewriting those to
  // disposable is how a settled receipt would later claim it archived output it never captured.
  if (resource.release_state !== 'not_requested' && resource.release_state !== 'retained') {
    return { action: 'refused', cause: 'release_committed' }
  }
  // `user_owned` is written with `user_takeover`, so a NULL label reads as the same claim; anything
  // else on a `user_owned` row is not a takeover claim and must not be rewritten as surface evidence.
  if (resource.retained_reason && resource.retained_reason !== 'user_takeover') {
    return { action: 'refused', cause: 'no_recorded_claim' }
  }
  const owner = this.getWorkerDispatch(resource.owner_dispatch_id)
  // Settled is a precondition of the correction, not just of the caller: release is post-completion
  // cleanup, so this method must not correct anything on a live or uncertain worker even if a
  // future caller forgets to ask. Reading it here keeps the guard next to the write it protects.
  if (!owner || !WORKER_SETTLED_STATES.includes(owner.state)) {
    return { action: 'refused', cause: 'dispatch_unsettled' }
  }
  const surface = workerTerminalSurfaceFromEffects(owner.effects, resource.terminal_handle)
  if (takeoverClaimIsUserReachable(surface)) {
    return { action: 'refused', cause: 'surface_reachable' }
  }
  // The correction's whole premise is that no human could have been at this terminal. A pane
  // mounted on the handle falsifies exactly that premise, and it is the one fact the creation
  // snapshot cannot contain, so it outranks the snapshot instead of being overruled by it.
  if (mountedPaneKey(mountedPane, resource.terminal_handle)) {
    return { action: 'refused', cause: 'pane_mounted' }
  }
  const changes = Number(
    this.db
      .prepare(
        `UPDATE worker_terminal_resources
         SET ownership_state = 'owned', retained_reason = 'background_surface',
             updated_at = datetime('now')
         WHERE id = ? AND ownership_state = 'user_owned'
           AND release_state IN ('not_requested', 'retained')
           AND (retained_reason IS NULL OR retained_reason = 'user_takeover')`
      )
      .run(resource.id).changes
  )
  if (changes === 0) {
    // The row left the states the predicate allows between the read and this write.
    return { action: 'refused', cause: 'release_committed' }
  }
  return {
    action: 'corrected',
    resource: requireWorkerTerminalResource(this, resource.id)
  }
}

/**
 * The row an `UPDATE ... WHERE id = ?` in this file just matched.
 *
 * Why not an assertion: `getWorkerTerminalResource` answers `undefined` for a missing row, and a
 * receipt typed with a row the read did not return would be a lie the compiler could not see. The
 * update matched by id, so a missing row here is a broken invariant rather than a race — say so
 * loudly instead of handing the caller a receipt built on an imagined row.
 */
function requireWorkerTerminalResource(db: OrchestrationDb, id: string): WorkerTerminalResourceRow {
  const row = db.getWorkerTerminalResource(id)
  if (!row) {
    throw new OrchestrationError(
      'dispatch_not_found',
      `Worker terminal resource ${id} disappeared while being updated.`
    )
  }
  return row
}

/**
 * Records the one fact this layer could prove and the durable row could not: a pane is mounted on
 * this handle now.
 *
 * Only a `user_owned` row with no label is touched — a row that already carries `user_takeover`
 * needs no write, and no other label may be invented here. Ownership never moves: this records why
 * the fence stands, so the next reader, retry or retirement inventory sees the same fact the
 * receipt reported instead of a NULL that reads as "unproven claim".
 */
function confirmMountedPaneTakeover(
  db: OrchestrationDb,
  resource: WorkerTerminalResourceRow
): WorkerTerminalResourceRow {
  if (resource.retained_reason) {
    return resource
  }
  const changes = Number(
    db.db
      .prepare(
        `UPDATE worker_terminal_resources
         SET retained_reason = 'user_takeover', updated_at = datetime('now')
         WHERE id = ? AND ownership_state = 'user_owned' AND retained_reason IS NULL
           AND release_state IN ('not_requested', 'retained')`
      )
      .run(resource.id).changes
  )
  return changes === 0 ? resource : requireWorkerTerminalResource(db, resource.id)
}

export function settleDeadWorkerTerminalRelease(
  this: OrchestrationDb,
  params: {
    requestingDispatchId: string
    resourceId: string
    processIncarnation: string
  }
):
  | { disposition: 'released'; resource: WorkerTerminalResourceRow }
  | { disposition: 'retained'; resource: WorkerTerminalResourceRow } {
  this.db.exec('BEGIN IMMEDIATE')
  try {
    const resource = this.getWorkerTerminalResource(params.resourceId)
    if (!resource) {
      throw new OrchestrationError(
        'dispatch_not_found',
        `Worker terminal resource ${params.resourceId} was not found.`
      )
    }
    const priorOwners = parseWorkerTerminalPriorOwnerIds(resource.prior_owner_dispatch_ids)
    const requesterRelated =
      resource.owner_dispatch_id === params.requestingDispatchId ||
      priorOwners?.includes(params.requestingDispatchId) === true
    const requester = this.getWorkerDispatch(params.requestingDispatchId)
    const owner = this.getWorkerDispatch(resource.owner_dispatch_id)
    const requesterSettled = Boolean(requester && WORKER_SETTLED_STATES.includes(requester.state))
    const ownerSettled = Boolean(owner && WORKER_SETTLED_STATES.includes(owner.state))
    // A positive process-exit verdict only proves the exact process is gone; release is terminal
    // cleanup and must also preserve the worker's output. The archive is only ever written while
    // `release_state = 'requested'`, so an owner asking to release a pane that never reached that
    // state can never produce one — demanding it retained the pane forever. That one case settles
    // as `unavailable`; wherever the capture is still reachable the archive stays mandatory.
    const archive = this.getWorkerTerminalArchive(resource.owner_dispatch_id)
    const archiveUnreachable =
      resource.owner_dispatch_id === params.requestingDispatchId &&
      (resource.release_state === 'not_requested' || resource.release_state === 'retained')
    if (
      !priorOwners ||
      !requesterRelated ||
      !requesterSettled ||
      !ownerSettled ||
      resource.process_incarnation !== params.processIncarnation ||
      (archive ? archive.resource_id !== resource.id : !archiveUnreachable) ||
      decideWorkerTerminalRelease(resource).action !== 'proceed'
    ) {
      this.db.exec('COMMIT')
      return { disposition: 'retained', resource }
    }
    this.db
      .prepare(
        `UPDATE worker_terminal_resources
         SET release_state = 'released', ownership_state = 'released', retained_reason = NULL,
             archive_status = COALESCE(?, archive_status),
             release_requested_at = COALESCE(release_requested_at, datetime('now')),
             release_completed_at = datetime('now'), release_error = NULL,
             updated_at = datetime('now')
         WHERE id = ? AND process_incarnation = ? AND ${WORKER_TERMINAL_RELEASABLE_ROW_SQL}`
      )
      .run(
        archive ? null : ('unavailable' satisfies WorkerTerminalArchiveStatus),
        params.resourceId,
        params.processIncarnation
      )
    const released = this.getWorkerTerminalResource(params.resourceId) as WorkerTerminalResourceRow
    this.db.exec('COMMIT')
    return released.release_state === 'released'
      ? { disposition: 'released', resource: released }
      : { disposition: 'retained', resource: released }
  } catch (error) {
    this.db.exec('ROLLBACK')
    throw error
  }
}

export type WorkerTerminalReleaseMethods = {
  requestWorkerTerminalRelease: typeof requestWorkerTerminalRelease
  downgradeUnreachableWorkerTerminalTakeover: typeof downgradeUnreachableWorkerTerminalTakeover
  settleDeadWorkerTerminalRelease: typeof settleDeadWorkerTerminalRelease
}

export function attachWorkerTerminalRelease(ctor: { prototype: object }): void {
  Object.assign(ctor.prototype, {
    requestWorkerTerminalRelease,
    downgradeUnreachableWorkerTerminalTakeover,
    settleDeadWorkerTerminalRelease
  })
}
