import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  COORD,
  OPERATOR,
  OTHER,
  WORKER,
  strictCoordinatorHarness
} from '../../../strict-coordinator-test-fixture'
import { createBoardRun, type BoardRpcHarness } from './board-rpc-test-fixture'

/**
 * The strict-Run admission branch (`rpc/strict-coordinator-request.ts`).
 *
 * A Worker may use the member methods of its **own** Run — that is the only way a Worker can post at all
 * (Decision D4) — but the same branch must still fence every other Run and every mismatched identity. These
 * cases go through the real dispatcher, so the branch really runs before any handler.
 */
describe('strict Run admission for Board member methods', () => {
  let h: BoardRpcHarness
  beforeEach(() => {
    h = strictCoordinatorHarness(false)
  })
  afterEach(() => h.close())

  it('admits a Worker on its own strict Run, which the tail would otherwise refuse', async () => {
    const board = createBoardRun(h, { strict: true })
    const listed = await h.call(
      'orchestration.boardList',
      { run: board.runId, from: WORKER },
      WORKER
    )
    expect(listed).toMatchObject({ ok: true })
  })

  it('refuses a Worker that names another Run, before the Board predicate is consulted', async () => {
    const mine = createBoardRun(h, { strict: true }).runId
    const another = createBoardRun(h, { withMember: false }).runId
    expect(
      await h.call('orchestration.boardList', { run: another, from: WORKER }, WORKER)
    ).toMatchObject({
      ok: false,
      error: {
        code: 'strict_coordinator_required',
        message: expect.stringContaining('does not match its Dispatch identity or the Run it named')
      }
    })
    // Nothing was read or written on either Run.
    expect(boardAccessCount(h, mine)).toBe(0)
    expect(boardAccessCount(h, another)).toBe(0)
  })

  it('refuses a Worker whose live identity no longer matches its Dispatch', async () => {
    const board = createBoardRun(h, { strict: true })
    // The same handle, a different launch secret: the proof is live but no longer *this* Dispatch.
    h.authorities.get(WORKER)!.launchTokenHash = 'replacement'
    expect(
      await h.call('orchestration.boardList', { run: board.runId, from: WORKER }, WORKER)
    ).toMatchObject({ ok: false, error: { code: 'strict_coordinator_required' } })
    expect(boardAccessCount(h, board.runId)).toBe(0)
  })

  it('keeps owner methods out of the Worker branch', async () => {
    const board = createBoardRun(h, { strict: true })
    // `boardClose` is not a member method, so the Worker never reaches it: the generic fence refuses.
    expect(
      await h.call('orchestration.boardClose', { run: board.runId, from: WORKER }, WORKER)
    ).toMatchObject({ ok: false, error: { code: 'strict_coordinator_required' } })
  })

  it('admits the pinned owner on the same strict Run', async () => {
    const board = createBoardRun(h, { strict: true })
    const closed = await h.call(
      'orchestration.boardClose',
      { run: board.runId, from: COORD },
      COORD
    )
    expect(closed).toMatchObject({ ok: true, result: { changed: true } })
  })

  it('refuses an ordinary observer terminal on a strict Run it does not own', async () => {
    const board = createBoardRun(h, { strict: true })
    expect(
      await h.call('orchestration.boardClose', { run: board.runId, from: OPERATOR }, OPERATOR)
    ).toMatchObject({ ok: false, error: { code: 'strict_coordinator_required' } })
    // Read-only inspection stays open to the control plane (§5.4 row 2).
    expect(
      await h.call('orchestration.boardInspect', { run: board.runId, from: OPERATOR }, OPERATOR)
    ).toMatchObject({ ok: true })
    expect(
      await h.call('orchestration.boardInspect', { run: board.runId, from: OTHER }, OTHER)
    ).toMatchObject({ ok: true })
  })
})

function boardAccessCount(h: BoardRpcHarness, runId: string): number {
  return (
    h.db.db
      .prepare('SELECT COUNT(*) AS c FROM orchestration_board_accesses WHERE run_id = ?')
      .get(runId) as { c: number }
  ).c
}
