import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  ORCHESTRATION_BOARD_RUNTIME_CAPABILITY,
  RUNTIME_CAPABILITIES
} from '../../../../../../shared/protocol-version'
import { WORKER, strictCoordinatorHarness } from '../../../strict-coordinator-test-fixture'
import { orchestrationRequest } from '../../../orchestration-session-caller-test-fixture'
import { boardRowCounts } from '../../../../orchestration/db/board/board-test-fixture'
import { createBoardRun, type BoardRpcHarness } from './board-rpc-test-fixture'

/**
 * `orchestration.board.v1` — the advertisement and the one capability-shaped refusal.
 *
 * A host without the Board answers `method_not_found`, which a client cannot tell from "this Run has no
 * Board", so D3/D6 negotiate this constant before offering Board commands or views (M0 §5.4). The server
 * side of that negotiation is `board_capability_missing`: a member read that arrives without a durable
 * request id has no way to record its audit row, and must refuse instead of returning unaudited content.
 */
describe('orchestration.board.v1', () => {
  let h: BoardRpcHarness
  beforeEach(() => {
    h = strictCoordinatorHarness(false)
  })
  afterEach(() => h.close())

  it('is advertised by the runtime the RPC server reports status for', () => {
    expect(ORCHESTRATION_BOARD_RUNTIME_CAPABILITY).toBe('orchestration.board.v1')
    expect(RUNTIME_CAPABILITIES).toContain(ORCHESTRATION_BOARD_RUNTIME_CAPABILITY)
    // `status.get` spreads `runtime.getStatus()` verbatim, so this is the list clients negotiate on.
    expect(h.runtime.getStatus().capabilities).toContain(ORCHESTRATION_BOARD_RUNTIME_CAPABILITY)
  })

  it('refuses a member list that carries no durable request id, and writes no access row', async () => {
    const { runId } = createBoardRun(h)
    const request = orchestrationRequest(
      'orchestration.boardList',
      { run: runId, from: WORKER },
      { evidence: h.evidence(WORKER) }
    )
    // The CLI mints this id for every durable mutation; a caller that drops it cannot be audited.
    const response = await h.dispatcher.dispatch({ ...request, orchestrationRequestId: undefined })

    expect(response).toMatchObject({
      ok: false,
      error: {
        code: 'board_capability_missing',
        message: expect.stringContaining('durable mutation request id'),
        data: { method: 'orchestration.boardList', reason: 'durable_request_id_missing' }
      }
    })
    expect(boardRowCounts(h.db, runId)).toEqual({ posts: 0, accesses: 0, revocations: 0 })
  })

  it('refuses a member read with no durable request id the same way', async () => {
    const { runId } = createBoardRun(h)
    const request = orchestrationRequest(
      'orchestration.boardRead',
      { run: runId, from: WORKER, post: 'bpost_missing' },
      { evidence: h.evidence(WORKER) }
    )
    expect(
      await h.dispatcher.dispatch({ ...request, orchestrationRequestId: undefined })
    ).toMatchObject({ ok: false, error: { code: 'board_capability_missing' } })
    expect(boardRowCounts(h.db, runId).accesses).toBe(0)
  })
})
