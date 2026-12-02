// RPC-level Board fixtures. Not production code.
//
// The store fixture (`orchestration/db/board/board-test-fixture.ts`) writes the `orchestration_boards`
// counters and synthetic Dispatch rows; what it cannot know is which terminal the RPC harness believes it
// is, so this file rebinds the created Run to that terminal and makes one Dispatch a member of it.
// Everything else — membership, quota, receipts, replay — runs the production paths.
import {
  createBoardTestRun,
  insertBoardDispatch,
  insertStrictCoordinator
} from '../../../../orchestration/db/board/board-test-fixture'
import type { BoardLimits } from '../../../../orchestration/db/board/board-types'
import { COORD, OTHER, WORKER } from '../../../strict-coordinator-test-fixture'
import type { strictCoordinatorHarness } from '../../../strict-coordinator-test-fixture'

export type BoardRpcHarness = ReturnType<typeof strictCoordinatorHarness>

export type BoardRunOptions = {
  /** Pin the Coordinator, so the Run is a strict-v1 Run with the live-owner predicate. */
  strict?: boolean
  /** Tighten individual frozen bounds for a refusal test. */
  limits?: Partial<BoardLimits>
  /** Bind the Run to another terminal than COORD (for `board_owner_required`). */
  ownerHandle?: string
  /** Create the WORKER member Dispatch. Off for a Run the Worker must *not* be a member of. */
  withMember?: boolean
}

export type BoardRun = { runId: string; memberDispatchId: string }

/**
 * A Board-enabled Run bound to `ownerHandle` (COORD by default), with `WORKER` as an active member.
 *
 * The rebinding is raw SQL on purpose: `createBoardTestRun` never creates a Board in production terms
 * (T1's `writeRunBoardConfig` owns that), and the RPC harness owns the live-terminal table, so this is
 * the join between the two fixtures rather than a second implementation of either.
 */
export function createBoardRun(h: BoardRpcHarness, options: BoardRunOptions = {}): BoardRun {
  const created = createBoardTestRun(h.db, options.limits ? { limits: options.limits } : {})
  const owner = authorityOf(h, options.ownerHandle ?? COORD)
  h.db.db
    .prepare('UPDATE runs SET coordinator_handle = ?, coordinator_pane_key = ? WHERE id = ?')
    .run(owner.terminalHandle, owner.paneKey, created.runId)
  if (options.strict) {
    insertStrictCoordinator(h.db, created.runId, {
      terminalHandle: owner.terminalHandle,
      paneKey: owner.paneKey ?? '',
      processIncarnation: owner.processIncarnation ?? '',
      launchTokenHash: owner.launchTokenHash ?? '',
      hostScope: owner.hostScope ?? { kind: 'local', hostId: 'local' }
    })
    // The database caches "does any strict Run exist" at open (production sets it in `createRun`); the
    // fixture writes the policy row itself, so it has to mirror that bit or the strict layer stays off.
    h.db.hasStrictCoordinatorRunsCache = true
  }
  if (options.withMember === false) {
    return { runId: created.runId, memberDispatchId: '' }
  }
  // Door by door: the Worker's Dispatch identity is exactly what the harness's live authority reports.
  const worker = authorityOf(h, WORKER)
  const memberDispatchId = insertBoardDispatch(h.db, {
    runId: created.runId,
    handle: WORKER,
    paneKey: worker.paneKey ?? '',
    launchTokenHash: worker.launchTokenHash ?? '',
    processIncarnation: worker.processIncarnation ?? '',
    hostScope: { kind: 'local', hostId: 'local' }
  })
  return { runId: created.runId, memberDispatchId }
}

/**
 * A Run with no Board configuration at all: the `board_disabled` case.
 *
 * Coordinated by OTHER on purpose: a strict Board Run in the same test is bound to COORD, and creating a
 * second Run for a coordinator already bound to a strict Run is itself a refusal.
 */
export function createBoardlessRun(h: BoardRpcHarness): string {
  return h.db.createRun({
    objective: 'ordinary run with no board',
    coordinatorHandle: OTHER,
    coordinatorPaneKey: authorityOf(h, OTHER).paneKey ?? ''
  }).id
}

export function authorityOf(h: BoardRpcHarness, handle: string) {
  const authority = h.authorities.get(handle)
  if (!authority) {
    throw new Error(`harness has no authority for ${handle}`)
  }
  return authority
}
