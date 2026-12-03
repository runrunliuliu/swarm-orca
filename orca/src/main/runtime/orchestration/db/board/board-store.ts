// Run-scoped Native Board store: sequences, quota/rate admission, immutable posts and access rows,
// append-only member revocations, close, snapshots/export and inspection counts (issue #137 / D2).
//
// Contract: `swarm/docs/design/peer-swarm-m0-decisions.md` §5.1–§5.7, `peer-swarm-board.md`
// §3.2–§3.4, and the storage shape frozen in `../schema/board-schema.ts` (v45). This module owns no
// RPC surface; the Board RPC methods are a later Task and call exactly these exports.
//
// PUBLIC API (stable — the RPC Task must not need to edit these files):
//
//   readBoardAdminState(db, runId)             boards row + camelCase limits, or undefined
//   assertBoardEnabled(db, runId)              the same, refusing board_disabled
//   readBoardMemberRevocation(db, runId, id)   the §5.2 fence row, if that member was revoked
//   appendBoardPost(db, input, recordReceipt?)       title/body/tags bounds, quota, rate, seq
//   appendBoardAccess(db, input, recordReceipt?)     descriptor-only audit row, quota, rate, seq
//   getBoardAccess(db, runId, accessId)              one stored access descriptor
//   replayBoardAccess(db, { runId, accessId })       §5.3 rebuild, never a fresh query
//   listBoardPosts(db, input)                  metadata-only page ascending by seq > since
//   readBoardPost(db, runId, postId)           full post, same Run only
//   revokeBoardMember(db, input, recordReceipt?)     append-only, idempotent
//   closeBoard(db, input, recordReceipt?)      one-way closed_at
//   boardExportPage(db, input)                 one snapshot-bound page (posts or accesses)
//   boardCounts(db, runId)                     inspection counters
//
// Everything a caller needs to type those calls lives in `board-types.ts`; the caller predicate lives
// in `board-member.ts`. The implementation is split by responsibility so each file stays reviewable:
//
//   board-rows.ts          projections pinned to the frozen schema + row/value shaping
//   board-admin-state.ts   the enabled-Board gate and the admin row
//   board-admission.ts     closed/revoked/quota/rate checks and §5.6 argument bounds
//   board-page-readers.ts  one ascending page, shared by the Worker list and export paths
//   board-post-store.ts    appendBoardPost
//   board-access-store.ts  appendBoardAccess, getBoardAccess, replayBoardAccess
//   board-read-store.ts    listBoardPosts, readBoardPost
//   board-close-revoke.ts  revokeBoardMember, closeBoard
//   board-export-store.ts  boardExportPage, boardCounts, the read transaction
//
// THE `recordReceipt` SEAM. Every mutating export takes an optional
// `recordReceipt?: (receipt: BoardMutationReceipt) => void`. It is invoked **inside** the write
// transaction, after the Board rows are written and before `COMMIT`, so the caller can persist its
// lightweight mutation receipt in the same transaction (atomically: either both survive or neither).
// The receipt is a reference — id/seq/revision — never a body or a returned list (§5.3). Its bytes, plus
// the bytes of the binding the caller persists beside it, are added to the access storage budget, so the
// 64 MiB bound covers both halves of a read's audit trail. That caller half is a **required** field
// (`appendBoardAccess`'s `receiptBytes`): a caller that persists no native binding passes `0`, a caller
// that does passes the exact serialized size, and no future caller can silently undercount the bound by
// omitting it (review P3-8).
// A recorder that throws rolls the whole write back, including the sequence allocation; the store does
// not catch it. The recorder must therefore be transaction-neutral (a plain INSERT): the store already
// holds the write lock.
//
// ATOMICITY. All mutating exports open their own `BEGIN IMMEDIATE` (or a `SAVEPOINT` when the caller
// already holds a transaction). The Board's own checks — closed, revocation, Dispatch-in-Run, quota,
// rate — run before this module writes anything, so they cannot leave a row behind. That is not the
// whole statement: `recordReceipt` runs *after* the rows, inside the same transaction, so a recorder
// that throws has already written them — what makes the refusal zero-row is the rollback that the
// transaction wrapper performs, including the sequence allocation the write consumed. Reads that must be
// mutually consistent (a page plus its counts, a snapshot's high-water marks) run in one read
// transaction, never as separate statements.
//
// DISPATCH REFERENCES ARE VALIDATED IN CODE, NOT BY FOREIGN KEY (§3.2). Foreign keys *are* enforced on
// this runtime (`node:sqlite` defaults them on, the bun driver sets the pragma explicitly, and the Board
// tables' own `REFERENCES` clauses are live), so this is not a "we run without FK" workaround. The reason
// is narrower: SQLite cannot add a foreign key to an existing table without rebuilding it, and the rule
// this surface needs is stronger than a reference — "the Dispatch exists **and** belongs to this Run".
// Every write therefore checks `dispatch_contexts.id AND run_id` inside its own transaction
// (`requireDispatchInRun`): a foreign or dangling dispatch is `board_run_mismatch` and writes nothing.
//
// WHAT THE STORE DELIBERATELY DOES NOT DO. It does not resolve callers (see `board-member.ts`), it does
// not create Boards (T1's `writeRunBoardConfig` writes `orchestration_boards`; there is no production
// creator here), and it does not write `orchestration_board_configs`. Read-only inspection
// (`boardExportPage`, an observer's `listBoardPosts`) never creates an access row: the decision to
// record an audit access belongs to the RPC layer, which calls `appendBoardAccess` before it returns
// member content — that ordering is the only place a closed Board could otherwise leak content.
export {
  assertBoardEnabled,
  readBoardAdminState,
  readBoardMemberRevocation
} from './board-admin-state'
export { appendBoardPost, type BoardPostAppendInput } from './board-post-store'
export {
  appendBoardAccess,
  getBoardAccess,
  replayBoardAccess,
  type BoardAccessAppendInput
} from './board-access-store'
export { listBoardPosts, readBoardPost } from './board-read-store'
export {
  closeBoard,
  revokeBoardMember,
  type BoardCloseInput,
  type BoardRevokeInput
} from './board-close-revoke'
export { boardCounts, boardExportPage } from './board-export-store'
