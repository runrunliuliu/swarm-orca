import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { COORD, WORKER, strictCoordinatorHarness } from '../../../strict-coordinator-test-fixture'
import { resultOf } from '../../../orchestration-session-caller-test-fixture'
import { boardRowCounts, readBoardRow } from '../../../../orchestration/db/board/board-test-fixture'
import type { OrchestrationDb } from '../../../../orchestration/db'
import { createBoardRun, type BoardRpcHarness } from './board-rpc-test-fixture'

const TITLE = 'TITLE-LEAK-CHECK'
const BODY = 'SECRET-BODY-TEXT'

/**
 * Lightweight receipts for `boardList`/`boardRead` (§5.3).
 *
 * The receipt is the audit reference; the page is rebuilt from the immutable access descriptor on a
 * replay, after re-authorization, and never stored. These cases read the actual `mutation_receipts` row,
 * because a response-only assertion cannot tell a descriptor from a full-page receipt.
 */
describe('Board list/read receipts stay descriptors', () => {
  let h: BoardRpcHarness
  let run: string
  let postId: string
  let memberDispatchId: string

  beforeEach(async () => {
    h = strictCoordinatorHarness(false)
    const board = createBoardRun(h)
    run = board.runId
    memberDispatchId = board.memberDispatchId
    const posted = resultOf(
      await h.call(
        'orchestration.boardPost',
        { run, from: WORKER, title: TITLE, body: BODY },
        WORKER,
        'req_post'
      )
    ) as { post: { postId: string } }
    postId = posted.post.postId
  })
  afterEach(() => h.close())

  const storedReceipt = (requestId: string): string => {
    const row = h.db.db
      .prepare('SELECT receipt FROM mutation_receipts WHERE request_id = ?')
      .get(requestId) as { receipt: string | null } | undefined
    return row?.receipt ?? ''
  }

  const accessCount = (): number => boardRowCounts(h.db, run).accesses

  it('replays a list from its descriptor with identical cursor and high-water values, one audit row', async () => {
    const first = resultOf(
      await h.call('orchestration.boardList', { run, from: WORKER }, WORKER, 'req_list')
    ) as {
      page: { nextSince: number; highWater: number; hasMore: boolean; posts: { postId: string }[] }
      revision: number
      access: { accessId: string; accessSeq: number; operation: string }
      mutation: { replayed: boolean }
    }
    expect(first.mutation.replayed).toBe(false)
    expect(accessCount()).toBe(1)

    const replay = resultOf(
      await h.call('orchestration.boardList', { run, from: WORKER }, WORKER, 'req_list')
    ) as typeof first

    expect(replay.mutation).toEqual({ requestId: 'req_list', replayed: true })
    expect(replay.page).toEqual(first.page)
    expect(replay.access).toEqual(first.access)
    expect(replay.revision).toBe(first.revision)
    // A replay re-audits nothing: one access row, and the page came from the descriptor.
    expect(accessCount()).toBe(1)
  })

  it('replays a read from its descriptor without storing or returning a second body copy', async () => {
    const first = resultOf(
      await h.call(
        'orchestration.boardRead',
        { run, from: WORKER, post: postId },
        WORKER,
        'req_read'
      )
    ) as { post: { body: string; postId: string }; access: { accessId: string } }
    expect(first.post.body).toBe(BODY)

    const replay = resultOf(
      await h.call(
        'orchestration.boardRead',
        { run, from: WORKER, post: postId },
        WORKER,
        'req_read'
      )
    ) as typeof first & { mutation: { replayed: boolean } }
    expect(replay.mutation.replayed).toBe(true)
    expect(replay.post).toEqual(first.post)
    expect(replay.access).toEqual(first.access)
    expect(accessCount()).toBe(1)
    expect(storedReceipt('req_read')).not.toContain(BODY)
  })

  it('stores the access reference and never the returned page', async () => {
    const listed = resultOf(
      await h.call('orchestration.boardList', { run, from: WORKER }, WORKER, 'req_stored')
    ) as { access: { accessId: string; accessSeq: number }; revision: number }

    const receipt = storedReceipt('req_stored')
    const parsed: unknown = JSON.parse(receipt)
    expect(parsed).toMatchObject({
      kind: 'access',
      runId: run,
      accessId: listed.access.accessId,
      accessSeq: listed.access.accessSeq,
      operation: 'list',
      revision: listed.revision
    })
    // Neither the page nor the post body is in the receipt.
    expect(receipt).not.toContain(TITLE)
    expect(receipt).not.toContain(BODY)
    expect(receipt).not.toContain('"posts"')
  })

  it('refuses a replay at the handler when the member was revoked after the original list', async () => {
    // §5.2: a revocation committed while the Dispatch is still active fences later admissions *and*
    // later replays — the audit reference is not a way to recover content from before the cut.
    //
    // Scope (review P3-1): this case proves the **handler's** re-authorization (`requireBoardMember`
    // before the rebuild), which is what a client actually experiences. The authority for
    // `replayBoardAccess`'s own `readerDispatchId` parameter — the store-side re-check inside the
    // rebuild — is `db/board/board-quota.test.ts` › "refuses a replay for a revoked reader even though
    // the descriptor is intact"; this case would pass without that parameter.
    const first = resultOf(
      await h.call('orchestration.boardList', { run, from: WORKER }, WORKER, 'req_revoked')
    ) as { page: unknown }
    expect(accessCount()).toBe(1)

    resultOf(
      await h.call(
        'orchestration.boardRevokeMember',
        { run, from: COORD, dispatch: memberDispatchId, reason: 'cutoff' },
        COORD
      )
    )

    expect(
      await h.call('orchestration.boardList', { run, from: WORKER }, WORKER, 'req_revoked')
    ).toMatchObject({
      ok: false,
      error: { code: 'board_member_revoked', data: { dispatchId: memberDispatchId } }
    })
    // The descriptor still exists — a replay is refused by authorization, not by a missing row.
    expect(boardRowCounts(h.db, run)).toEqual({ posts: 1, accesses: 1, revocations: 1 })
    expect(first.page).toBeDefined()
  })

  it('counts the receipt half of a read inside the access storage budget', async () => {
    // §5.3: receipt bytes count toward the access budget (review P3-8). The bound is asserted against the
    // two halves the server actually persists: the access descriptor and the native receipt row.
    const listed = resultOf(
      await h.call('orchestration.boardList', { run, from: WORKER }, WORKER, 'req_budget')
    ) as { access: { accessId: string } }
    const access = h.db.db
      .prepare(
        `SELECT query_json, returned_ids_json, response_descriptor_json
         FROM orchestration_board_accesses WHERE access_id = ?`
      )
      .get(listed.access.accessId) as {
      query_json: string
      returned_ids_json: string
      response_descriptor_json: string
    }
    const receipt = h.db.db
      .prepare(
        `SELECT caller_fingerprint, request_id, method, payload_hash, receipt
         FROM mutation_receipts WHERE request_id = ?`
      )
      .get('req_budget') as {
      caller_fingerprint: string
      request_id: string
      method: string
      payload_hash: string
      receipt: string
    }

    const descriptorBytes =
      Buffer.byteLength(access.query_json, 'utf8') +
      Buffer.byteLength(access.returned_ids_json, 'utf8') +
      Buffer.byteLength(access.response_descriptor_json, 'utf8')
    const bindingBytes = Buffer.byteLength(
      JSON.stringify({
        callerFingerprint: receipt.caller_fingerprint,
        requestId: receipt.request_id,
        method: receipt.method,
        payloadHash: receipt.payload_hash
      }),
      'utf8'
    )

    expect(readBoardRow(h.db, run).access_bytes_total).toBe(
      descriptorBytes + Buffer.byteLength(receipt.receipt, 'utf8') + bindingBytes
    )
    // The receipt half is genuinely inside the budget, and no body is stored either way.
    expect(Buffer.byteLength(receipt.receipt, 'utf8') + bindingBytes).toBeGreaterThan(0)
    expect(receipt.receipt).not.toContain(BODY)
    expect(access.query_json).not.toContain(BODY)
  })

  it('refuses a replay whose access row is gone instead of answering with the descriptor', async () => {
    resultOf(await h.call('orchestration.boardList', { run, from: WORKER }, WORKER, 'req_lost'))
    const row = h.db.db
      .prepare('SELECT caller_fingerprint FROM mutation_receipts WHERE request_id = ?')
      .get('req_lost') as { caller_fingerprint: string }
    // The descriptor still parses; its referenced row does not exist any more (a pruned/foreign row is
    // the same refusal, so a replay cannot be used as an existence oracle).
    h.db.db
      .prepare(
        'UPDATE mutation_receipts SET receipt = ? WHERE caller_fingerprint = ? AND request_id = ?'
      )
      .run(
        JSON.stringify({
          kind: 'access',
          runId: run,
          revision: 1,
          accessId: 'bacc_missing',
          accessSeq: 1,
          operation: 'list'
        }),
        row.caller_fingerprint,
        'req_lost'
      )

    expect(
      await h.call('orchestration.boardList', { run, from: WORKER }, WORKER, 'req_lost')
    ).toMatchObject({
      ok: false,
      error: { code: 'board_replay_unavailable', data: { accessId: 'bacc_missing' } }
    })
  })

  it('keeps a crashed pending receipt fenced as operation_unknown, never a retry', async () => {
    const original = h.db.beginMutationReceipt.bind(h.db)
    let identity: Parameters<OrchestrationDb['beginMutationReceipt']>[0] | undefined
    // Only this spy is restored: `vi.restoreAllMocks()` would also restore the harness's live-terminal
    // spies, which changes the payload hash the executor computes for the second request.
    const beginSpy = vi.spyOn(h.db, 'beginMutationReceipt').mockImplementation((candidate) => {
      identity = candidate
      return original(candidate)
    })
    resultOf(await h.call('orchestration.boardList', { run, from: WORKER }, WORKER, 'req_crash'))
    beginSpy.mockRestore()
    if (!identity) {
      throw new Error('the executor never began a receipt')
    }

    // What a process that died between BEGIN and COMMIT leaves behind.
    h.db.db
      .prepare(
        `UPDATE mutation_receipts SET state = 'pending', receipt = NULL
         WHERE caller_fingerprint = ? AND request_id = ?`
      )
      .run(identity.callerFingerprint, identity.requestId)

    expect(
      await h.call('orchestration.boardList', { run, from: WORKER }, WORKER, 'req_crash')
    ).toMatchObject({ ok: false, error: { code: 'operation_unknown' } })
    expect(accessCount()).toBe(1)
  })

  it('discards the pending row of a refused post and writes no post', async () => {
    resultOf(await h.call('orchestration.boardClose', { run, from: COORD }, COORD, 'req_close'))
    expect(
      await h.call(
        'orchestration.boardPost',
        { run, from: WORKER, title: 'refused', body: 'refused body' },
        WORKER,
        'req_refused'
      )
    ).toMatchObject({ ok: false, error: { code: 'board_closed' } })

    const row = h.db.db
      .prepare('SELECT state FROM mutation_receipts WHERE request_id = ?')
      .get('req_refused')
    expect(row).toBeUndefined()
    expect(boardRowCounts(h.db, run).posts).toBe(1)
  })
})
