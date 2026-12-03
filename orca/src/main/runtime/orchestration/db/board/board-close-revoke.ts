// Run-owner mutations: append-only member revocation (§5.2) and one-way close (§5.5/§3.3).
import { assertBoardEnabled, readBoardMemberRevocation } from './board-admin-state'
import { requireAuthority, requireDispatchInRun, requireReason } from './board-admission'
import type {
  BoardAuthorityRef,
  BoardCloseResult,
  BoardDatabase,
  BoardReceiptRecorder,
  BoardRevocationResult
} from './board-types'
import {
  beginLifecycleWriteTransaction,
  commitLifecycleWriteTransaction,
  rollbackLifecycleWriteTransaction
} from '../lifecycle-transition'
import { exposeUtcTimestamp } from '../utc-timestamp'

export type BoardRevokeInput = {
  runId: string
  dispatchId: string
  authority: BoardAuthorityRef
  reason: string
}

/**
 * Append-only member revocation (§5.2, option A).
 *
 * The row alone is the fence: this does not look at Dispatch settlement and calls no stop/release
 * path, so it takes effect during stop grace. Repeating it for the same `(runId, dispatchId)` returns
 * the existing row and does not advance `revision` again.
 *
 * A new revocation must name a Dispatch of this Run (§3.2; checked in code because SQLite cannot add a
 * `REFERENCES` to an existing column without a table rebuild, and a reference would not carry the Run).
 * Without it, a typo'd id would persist a permanent no-op fence and a cross-Run id would be accepted and
 * fence nothing — both advance `revision` while fencing nobody (review P2-2).
 */
export function revokeBoardMember(
  db: BoardDatabase,
  input: BoardRevokeInput,
  recordReceipt?: BoardReceiptRecorder
): BoardRevocationResult {
  const reason = requireReason(input.reason)
  const authorityJson = JSON.stringify(requireAuthority(input.authority))
  assertBoardEnabled(db, input.runId)
  const transaction = beginLifecycleWriteTransaction(db.db, 'board_revoke_member')
  try {
    const state = assertBoardEnabled(db, input.runId)
    const existing = readBoardMemberRevocation(db, input.runId, input.dispatchId)
    if (existing) {
      commitLifecycleWriteTransaction(db.db, transaction)
      return { revocation: existing, revision: state.board.revision, changed: false }
    }
    requireDispatchInRun(db, input.runId, input.dispatchId)
    db.db
      .prepare(
        `INSERT INTO orchestration_board_member_revocations (
           run_id, dispatch_id, revoked_at, authority_json, reason
         ) VALUES (?, ?, datetime('now'), ?, ?)`
      )
      .run(input.runId, input.dispatchId, authorityJson, reason)
    const revision = state.board.revision + 1
    db.db
      .prepare('UPDATE orchestration_boards SET revision = ? WHERE run_id = ?')
      .run(revision, input.runId)
    // Read back inside the transaction: the server timestamp is the row's, not the caller's.
    const revocation = readBoardMemberRevocation(db, input.runId, input.dispatchId)!
    recordReceipt?.({
      kind: 'revocation',
      runId: input.runId,
      revision,
      dispatchId: input.dispatchId,
      revokedAt: revocation.revoked_at
    })
    commitLifecycleWriteTransaction(db.db, transaction)
    return { revocation, revision, changed: true }
  } catch (error) {
    rollbackLifecycleWriteTransaction(db.db, transaction)
    throw error
  }
}

export type BoardCloseInput = {
  runId: string
  authority: BoardAuthorityRef
}

/**
 * One-way close. A repeat returns the same `closedAt` with `changed: false` (the RPC layer reports
 * `effectsApplied: false`) and does not advance `revision`.
 *
 * The closing authority is not a column of `orchestration_boards` (the schema is frozen), so it is
 * carried by the caller's `recordReceipt` receipt rather than dropped.
 */
export function closeBoard(
  db: BoardDatabase,
  input: BoardCloseInput,
  recordReceipt?: BoardReceiptRecorder
): BoardCloseResult {
  requireAuthority(input.authority)
  assertBoardEnabled(db, input.runId)
  const transaction = beginLifecycleWriteTransaction(db.db, 'board_close')
  try {
    const state = assertBoardEnabled(db, input.runId)
    if (state.board.closed_at) {
      const closedAt = exposeUtcTimestamp(state.board.closed_at) ?? state.board.closed_at
      commitLifecycleWriteTransaction(db.db, transaction)
      return { closedAt, revision: state.board.revision, changed: false }
    }
    db.db
      .prepare(`UPDATE orchestration_boards SET closed_at = datetime('now') WHERE run_id = ?`)
      .run(input.runId)
    const revision = state.board.revision + 1
    db.db
      .prepare('UPDATE orchestration_boards SET revision = ? WHERE run_id = ?')
      .run(revision, input.runId)
    const closedAtRaw = (
      db.db
        .prepare('SELECT closed_at FROM orchestration_boards WHERE run_id = ?')
        .get(input.runId) as { closed_at: string }
    ).closed_at
    const closedAt = exposeUtcTimestamp(closedAtRaw) ?? closedAtRaw
    recordReceipt?.({ kind: 'close', runId: input.runId, revision, closedAt })
    commitLifecycleWriteTransaction(db.db, transaction)
    return { closedAt, revision, changed: true }
  } catch (error) {
    rollbackLifecycleWriteTransaction(db.db, transaction)
    throw error
  }
}
