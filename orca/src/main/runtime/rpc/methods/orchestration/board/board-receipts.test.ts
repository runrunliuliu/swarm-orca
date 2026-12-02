import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { COORD, WORKER, strictCoordinatorHarness } from '../../../strict-coordinator-test-fixture'
import { resultOf } from '../../../orchestration-session-caller-test-fixture'
import { boardRowCounts } from '../../../../orchestration/db/board/board-test-fixture'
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

  beforeEach(async () => {
    h = strictCoordinatorHarness(false)
    run = createBoardRun(h).runId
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

  it('refuses a replay whose access row is gone instead of answering with the descriptor', async () => {
    resultOf(await h.call('orchestration.boardList', { run, from: WORKER }, WORKER, 'req_lost'))
    const row = h.db.db
      .prepare('SELECT caller_fingerprint FROM mutation_receipts WHERE request_id = ?')
      .get('req_lost') as { caller_fingerprint: string }
    // The descriptor still parses; its referenced row does not exist any more (a pruned/foreign row is
    // the same refusal, so a replay cannot be used as an existence oracle).
    h.db.db
      .prepare('UPDATE mutation_receipts SET receipt = ? WHERE caller_fingerprint = ? AND request_id = ?')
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
