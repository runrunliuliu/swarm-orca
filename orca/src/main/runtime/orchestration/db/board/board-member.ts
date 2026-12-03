// The one shared Board caller predicate (§5.1) and its two assertions.
//
// Why this module exists: M0 §5.1 freezes a single server-side judgement — "member = a Dispatch of
// *this* Run, still `pending`/`dispatched`, whose assignee's **live** identity equals the recorded
// field set" — and explicitly forbids a second, private copy of the comparison. `boardPost`/`boardList`
// /`boardRead` (D2) and the CLI (D3) all come here, so a member cannot be one thing in the RPC layer
// and another in an export.
//
// The two inputs are deliberately separate:
//   * `proof` is what `runtime.verifyOrchestrationCompatibilityCaller` froze from the live PTY for
//     this request. It is obtained by the RPC layer, never here, so this predicate stays testable and
//     has exactly one caller.
//   * `runtime` is consulted only to re-read the live authority for `proof.terminalHandle`, i.e. to
//     confirm the identity still describes a live terminal. A released or reused terminal therefore
//     resolves as `observer`, never as an inherited membership (§5.1).
//
// Honest boundary (§5.4): the observer role is reachable by any process that drops its member
// evidence, because the control-plane bearer is readable across the UID. "A Worker cannot become an
// observer" is a discipline, not an isolation boundary — do not describe it as a security control.
import type { OrchestrationCompatibilityCallerAuthority } from '../../../runtime-terminal-contracts'
import { dispatchLiveIdentityMatches } from '../../../rpc/strict-coordinator-authority'
import { strictCoordinatorPolicy } from '../../strict-coordinator-policy'
import type { DispatchContextRow } from '../../types'
import { isEquivalentPaneKey } from '../pane-key-match'
import { assertBoardEnabled, readBoardMemberRevocation } from './board-store'
import {
  boardRefusal,
  type BoardCallerRole,
  type BoardDatabase,
  type BoardMemberRole,
  type BoardObserverRole
} from './board-types'

/** The verified caller proof; the RPC layer passes what `verifyOrchestrationCompatibilityCaller` returned. */
export type BoardCallerProof = OrchestrationCompatibilityCallerAuthority

/**
 * What the predicate needs from the runtime: the live terminal authority for a handle.
 *
 * `OrcaRuntimeService` satisfies this structurally; a test passes a stub, which keeps the "wrong
 * pane key / incarnation / launch token" cases expressible without a real PTY.
 */
export type BoardCallerRuntime = {
  getOrchestrationDispatchAuthority(terminalHandle: string): {
    terminalHandle: string
    paneKey: string | null
    launchTokenHash: string | null
    processIncarnation: string | null
    hostScope: unknown
  } | null
}

type MemberCandidate = Pick<
  DispatchContextRow,
  | 'id'
  | 'assignee_handle'
  | 'assignee_pane_key'
  | 'launch_token_hash'
  | 'process_incarnation'
  | 'host_scope'
> & { run_id: string }

// Why newest-first: the same rule the pane/handle lookups use — an unordered LIMIT could pin a stale
// row if a handle ever has two active Dispatches.
const RUN_MEMBER_CANDIDATES_SQL = `SELECT id, run_id, assignee_handle, assignee_pane_key,
         launch_token_hash, process_incarnation, host_scope
       FROM dispatch_contexts
       WHERE run_id = ? AND assignee_handle = ? AND status IN ('pending', 'dispatched')
       ORDER BY rowid DESC`

const OTHER_RUN_CANDIDATES_SQL = `SELECT id, run_id, assignee_handle, assignee_pane_key,
         launch_token_hash, process_incarnation, host_scope
       FROM dispatch_contexts
       WHERE assignee_handle = ? AND run_id <> ? AND status IN ('pending', 'dispatched')
       ORDER BY rowid DESC`

// Why by handle, not by the matched candidate: a revoked member whose terminal restarted has a new live
// identity, so it matches no candidate — but its Dispatch is still `dispatched` in stop grace, and the
// revocation must fence it before the observer fallback can hand it `boardInspect`/`boardExport` (§5.2).
const REVOKED_MEMBER_BY_TERMINAL_SQL = `SELECT revocation.dispatch_id
       FROM orchestration_board_member_revocations AS revocation
       JOIN dispatch_contexts AS dispatch ON dispatch.id = revocation.dispatch_id
       WHERE revocation.run_id = ? AND dispatch.assignee_handle = ?
         AND dispatch.status IN ('pending', 'dispatched')
       ORDER BY revocation.revoked_at DESC
       LIMIT 1`

/**
 * Resolve this caller for `runId`: an active member Dispatch of that Run, or the observer role.
 *
 * A missing proof resolves as the observer role (see the early return below); the two assertions in
 * this module keep the member and observer method sets from swapping roles.
 *
 * Refusals, in the order they are decided:
 *   * `board_disabled` — the Run has no enabled Board (no `orchestration_boards` row).
 *   * `board_run_mismatch` — no member in this Run, but the same live identity is an active Dispatch
 *     of another Run: the evidence points elsewhere, so returning "observer" would hide a mistake
 *     (or a cross-Run probe) behind a legitimate role.
 *   * `board_member_revoked` — a member matched, or the caller's terminal carries a revoked Dispatch of
 *     this Run that is still active (a restarted terminal does not shed the fence), and a §5.2
 *     revocation row fences it.
 *
 * A *different* Dispatch on the same reused terminal is a different identity: the revocation join above
 * is by `dispatch_id`, so the old fence never applies to a new assignee.
 */
export function resolveBoardCaller(
  runtime: BoardCallerRuntime,
  db: BoardDatabase,
  runId: string,
  proof?: BoardCallerProof
): BoardCallerRole {
  assertBoardEnabled(db, runId)
  // No proof at all is the control-plane observer path M0 §5.4 freezes: a desktop IPC / orcad RPC
  // caller holding the runtime bearer and presenting no member evidence. It is *only* reachable for
  // `boardInspect`/`boardExport` (a member method then refuses with `board_observer_required`), and it
  // is the same-UID discipline the record documents, not an isolation boundary: a process can drop its
  // own evidence. Present-but-invalid evidence never lands here — the RPC layer refuses it first, so
  // this branch is exactly "nothing was claimed", never "the claim failed".
  if (!proof) {
    return { role: 'observer' }
  }
  // The proof's pane must still be the live pane: `verifyOrchestrationCompatibilityCaller` returns the
  // live pane key, so a difference means the caller is presenting a proof of a different incarnation.
  const live = runtime.getOrchestrationDispatchAuthority(proof.terminalHandle)
  const liveIdentity =
    live && live.paneKey && isEquivalentPaneKey(proof.paneKey, live.paneKey)
      ? {
          paneKey: live.paneKey,
          launchTokenHash: live.launchTokenHash,
          processIncarnation: live.processIncarnation,
          hostScope: live.hostScope
        }
      : null
  const candidates = db.db
    .prepare(RUN_MEMBER_CANDIDATES_SQL)
    .all(runId, proof.terminalHandle) as MemberCandidate[]

  if (liveIdentity) {
    const member = candidates.find(
      (candidate) =>
        // A controller pane is never a member (§5.1: the Coordinator cannot be its own Worker), even
        // if a row somehow names it.
        !isControllerPane(db, runId, liveIdentity.paneKey) &&
        dispatchLiveIdentityMatches(candidate, liveIdentity)
    )
    if (member) {
      const revocation = readBoardMemberRevocation(db, runId, member.id)
      if (revocation) {
        throw boardRefusal(
          'board_member_revoked',
          `Dispatch ${member.id} was revoked from the Board of Run ${runId} at ${revocation.revoked_at}.`,
          { runId, dispatchId: member.id, revokedAt: revocation.revoked_at }
        )
      }
      return { role: 'member', dispatchId: member.id, terminalId: proof.terminalHandle }
    }
  }

  assertNotRevokedMemberOnTerminal(db, runId, proof)
  assertNotAnotherRunsMember(db, runId, proof, liveIdentity)
  return { role: 'observer' }
}

/**
 * Member-only methods (`boardPost`, `boardList`, `boardRead`).
 *
 * A caller that resolved as `observer` is refused with `board_observer_required`: §5.6 freezes this
 * code set, and this is the same "the caller's role does not authorize this method" refusal as the
 * member-calling-an-observer-method direction (§5.4). A controller or a human cannot post in v1.
 */
export function assertBoardMember(role: BoardCallerRole): BoardMemberRole {
  if (role.role !== 'member') {
    throw boardRefusal(
      'board_observer_required',
      'This caller resolved as the Run owner / control plane, not as an active member Dispatch. Posting, listing and reading the Board require a member Dispatch; a controller or human cannot post in v1.',
      { resolved: role.role }
    )
  }
  return role
}

/**
 * Observer-only methods (`boardInspect`, `boardExport`).
 *
 * A member must not silently take the observer role: that would let a Worker read or export without
 * the audit access row that every member list/read records (§5.4).
 */
export function assertObserver(role: BoardCallerRole): BoardObserverRole {
  if (role.role === 'member') {
    throw boardRefusal(
      'board_observer_required',
      'This caller is an active member Dispatch of the Run; a member cannot take the observer role. Use the member method, which records the access, or ask the Run owner to export.',
      { dispatchId: role.dispatchId }
    )
  }
  return role
}

function isControllerPane(
  db: BoardDatabase,
  runId: string,
  paneKey: string | null | undefined
): boolean {
  if (!paneKey) {
    return false
  }
  const policy = strictCoordinatorPolicy(db, runId)
  return policy ? isEquivalentPaneKey(paneKey, policy.authority.paneKey) : false
}

function assertNotRevokedMemberOnTerminal(
  db: BoardDatabase,
  runId: string,
  proof: BoardCallerProof
): void {
  const row = db.db.prepare(REVOKED_MEMBER_BY_TERMINAL_SQL).get(runId, proof.terminalHandle) as
    | { dispatch_id: string }
    | undefined
  if (row) {
    throw boardRefusal(
      'board_member_revoked',
      `Terminal ${proof.terminalHandle} still holds the revoked Dispatch ${row.dispatch_id} of Run ${runId}; a revoked member is not an observer.`,
      { runId, dispatchId: row.dispatch_id }
    )
  }
}

function assertNotAnotherRunsMember(
  db: BoardDatabase,
  runId: string,
  proof: BoardCallerProof,
  liveIdentity: {
    paneKey: string | null
    launchTokenHash: string | null
    processIncarnation: string | null
    hostScope: unknown
  } | null
): void {
  const rows = db.db
    .prepare(OTHER_RUN_CANDIDATES_SQL)
    .all(proof.terminalHandle, runId) as MemberCandidate[]
  // With no live authority to compare against, the handle alone is the caller's asserted identity;
  // an active Dispatch of another Run under that handle still means "the evidence points elsewhere".
  const match = liveIdentity
    ? rows.find((row) => dispatchLiveIdentityMatches(row, liveIdentity))
    : rows[0]
  if (match) {
    throw boardRefusal(
      'board_run_mismatch',
      `Terminal ${proof.terminalHandle} is an active Dispatch of Run ${match.run_id}, not of Run ${runId}.`,
      { runId, dispatchRunId: match.run_id, dispatchId: match.id }
    )
  }
}
