import { afterEach, describe, expect, it } from 'vitest'
import {
  COORD,
  OTHER,
  WORKER,
  strictCoordinatorHarness
} from '../../../strict-coordinator-test-fixture'
import { resultOf } from '../../../orchestration-session-caller-test-fixture'
import {
  insertBoardDispatch,
  createBoardOffTestRun
} from '../../../../orchestration/db/board/board-test-fixture'
import { authorityOf, createBoardRun, type BoardRpcHarness } from './board-rpc-test-fixture'

/**
 * The Worker-to-Worker Board chain (§3.4 + issue #193), on one Board-enabled Run:
 *
 *   A posts two distinguishable findings → B lists their metadata → B reads one body → the observer
 *   inspects → posts and access audit are reconciled, and the observer's read changes no counter.
 *
 * Two members, not one: a single-actor test can say "members may post" but not "a teammate can find
 * it", and the audit fields that matter (`operation`, the reader's Dispatch, the returned post ids) only
 * differ when there are two of them. Every assertion reads the production path: RPC admission, the store,
 * and the access rows the server wrote.
 */

type AccessRow = {
  seq: number
  reader_dispatch_id: string
  reader_terminal_id: string
  operation: string
  returned_ids_json: string
}

type Chain = { h: BoardRpcHarness; run: string; alice: string; bob: string }

/** One Board-enabled Run with two active member Dispatches: A (`WORKER`) and B (`OTHER`). */
function buildChain(): Chain {
  const h = strictCoordinatorHarness(false)
  const created = createBoardRun(h)
  const bobAuthority = authorityOf(h, OTHER)
  const bob = insertBoardDispatch(h.db, {
    runId: created.runId,
    handle: OTHER,
    paneKey: bobAuthority.paneKey ?? '',
    launchTokenHash: bobAuthority.launchTokenHash ?? '',
    processIncarnation: bobAuthority.processIncarnation ?? '',
    hostScope: { kind: 'local', hostId: 'local' }
  })
  return { h, run: created.runId, alice: created.memberDispatchId, bob }
}

const accessRows = (h: BoardRpcHarness, run: string): AccessRow[] =>
  h.db.db
    .prepare(
      `SELECT seq, reader_dispatch_id, reader_terminal_id, operation, returned_ids_json
         FROM orchestration_board_accesses WHERE run_id = ? ORDER BY seq`
    )
    .all(run) as AccessRow[]

describe('Board chain between two member Workers and an observer', () => {
  let chain: Chain | undefined
  afterEach(() => {
    chain?.h.close()
    chain = undefined
  })

  it('reconciles two posts, their metadata, one body and the audit rows', async () => {
    chain = buildChain()
    const { h, run, alice, bob } = chain

    const first = resultOf(
      await h.call(
        'orchestration.boardPost',
        {
          run,
          from: WORKER,
          title: 'tokens double on retry',
          body: 'repro: rerun step 4',
          tag: ['finding']
        },
        WORKER
      )
    ) as { post: { postId: string; seq: number; authorDispatchId: string } }
    const second = resultOf(
      await h.call(
        'orchestration.boardPost',
        {
          run,
          from: WORKER,
          title: 'config flag is ignored',
          body: 'details in src/config.ts',
          tag: ['problem']
        },
        WORKER
      )
    ) as { post: { postId: string; seq: number; authorDispatchId: string } }
    expect(first.post).toMatchObject({ seq: 1, authorDispatchId: alice })
    expect(second.post).toMatchObject({ seq: 2, authorDispatchId: alice })

    // B browses metadata only: no body comes back, and both posts are visible in seq order.
    const listed = resultOf(
      await h.call('orchestration.boardList', { run, from: OTHER }, OTHER)
    ) as {
      page: {
        posts: Record<string, unknown>[]
        nextSince: number
        highWater: number
        hasMore: boolean
      }
      access: { accessId: string; accessSeq: number; operation: string }
    }
    expect(listed.page.posts.map((post) => post.postId)).toEqual([
      first.post.postId,
      second.post.postId
    ])
    expect(listed.page.posts.map((post) => post.title)).toEqual([
      'tokens double on retry',
      'config flag is ignored'
    ])
    expect(listed.page.posts.every((post) => !('body' in post))).toBe(true)
    expect(listed.page).toMatchObject({ nextSince: 2, highWater: 2, hasMore: false })
    expect(listed.access.operation).toBe('list')

    // B reads one body, and only that one.
    const read = resultOf(
      await h.call('orchestration.boardRead', { run, from: OTHER, post: second.post.postId }, OTHER)
    ) as {
      post: { body: string; postId: string; authorDispatchId: string }
      access: { operation: string }
    }
    expect(read.post).toMatchObject({
      postId: second.post.postId,
      authorDispatchId: alice,
      body: 'details in src/config.ts'
    })
    expect(read.access.operation).toBe('read')

    // The audit says exactly who did what, in which order, over which post ids.
    expect(
      accessRows(h, run).map((row) => ({
        seq: row.seq,
        reader: row.reader_dispatch_id,
        terminal: row.reader_terminal_id,
        operation: row.operation,
        returned: JSON.parse(row.returned_ids_json)
      }))
    ).toEqual([
      {
        seq: 1,
        reader: bob,
        terminal: OTHER,
        operation: 'list',
        returned: [first.post.postId, second.post.postId]
      },
      { seq: 2, reader: bob, terminal: OTHER, operation: 'read', returned: [second.post.postId] }
    ])

    // The observer sees the same two posts and both audit rows, and changes neither counter.
    const before = resultOf(
      await h.call('orchestration.boardInspect', { run, from: COORD }, COORD)
    ) as { counts: { postCount: number; accessCount: number } }
    const inspected = resultOf(
      await h.call(
        'orchestration.boardInspect',
        { run, from: COORD, post: second.post.postId, accessCursor: 0, accessLimit: 20 },
        COORD
      )
    ) as {
      counts: { postCount: number; accessCount: number }
      post: { body: string }
      accesses: { accesses: { readerDispatchId: string; operation: string }[] }
    }
    expect(inspected.counts).toMatchObject({ postCount: 2, accessCount: 2 })
    expect(inspected.post.body).toBe('details in src/config.ts')
    expect(inspected.accesses.accesses.map((row) => [row.readerDispatchId, row.operation])).toEqual(
      [
        [bob, 'list'],
        [bob, 'read']
      ]
    )
    // §3.4: an observer open is not a Worker read — the counter is identical after it too.
    const after = resultOf(
      await h.call('orchestration.boardInspect', { run, from: COORD }, COORD)
    ) as { counts: { accessCount: number } }
    expect(after.counts.accessCount).toBe(before.counts.accessCount)
    expect(accessRows(h, run)).toHaveLength(2)
  })

  it('pages incrementally with --since and one fixed traversal', async () => {
    chain = buildChain()
    const { h, run } = chain
    const posted: string[] = []
    for (const title of ['one', 'two', 'three']) {
      const receipt = resultOf(
        await h.call(
          'orchestration.boardPost',
          { run, from: WORKER, title, body: `${title} body` },
          WORKER
        )
      ) as { post: { postId: string } }
      posted.push(receipt.post.postId)
    }

    const pageOne = resultOf(
      await h.call('orchestration.boardList', { run, from: OTHER, limit: 2 }, OTHER)
    ) as { page: { posts: { postId: string }[]; nextSince: number; hasMore: boolean } }
    expect(pageOne.page.posts.map((post) => post.postId)).toEqual(posted.slice(0, 2))
    expect(pageOne.page.hasMore).toBe(true)

    const pageTwo = resultOf(
      await h.call(
        'orchestration.boardList',
        { run, from: OTHER, since: pageOne.page.nextSince, limit: 2 },
        OTHER
      )
    ) as { page: { posts: { postId: string }[]; hasMore: boolean } }
    expect(pageTwo.page.posts.map((post) => post.postId)).toEqual(posted.slice(2))
    expect(pageTwo.page.hasMore).toBe(false)

    // Two pages are two accesses, not two reads of the same rows twice.
    expect(accessRows(h, run).map((row) => row.operation)).toEqual(['list', 'list'])
  })

  it('replays the same list request instead of recording a second read', async () => {
    chain = buildChain()
    const { h, run } = chain
    resultOf(
      await h.call('orchestration.boardPost', { run, from: WORKER, title: 't', body: 'b' }, WORKER)
    )

    const first = resultOf(
      await h.call('orchestration.boardList', { run, from: OTHER }, OTHER, 'req_chain_list')
    ) as { page: unknown; access: unknown; mutation: { replayed: boolean } }
    expect(first.mutation.replayed).toBe(false)
    const replay = resultOf(
      await h.call('orchestration.boardList', { run, from: OTHER }, OTHER, 'req_chain_list')
    ) as typeof first

    expect(replay.mutation.replayed).toBe(true)
    expect(replay.page).toEqual(first.page)
    expect(replay.access).toEqual(first.access)
    expect(accessRows(h, run)).toHaveLength(1)
  })

  it('finds the Run from the Dispatch id a preamble already carries, then reads it back', async () => {
    chain = buildChain()
    const { h, run, bob } = chain
    // The injected preamble prints the Task and Dispatch ids but never the Run id, and
    // `run-current` resolves a coordinator binding only. This is the supported answer, asked with the
    // member's own caller context (no owner or observer evidence involved).
    const shown = resultOf(await h.call('orchestration.workerShow', { dispatch: bob }, OTHER)) as {
      dispatch: { id: string; runId: string }
    }
    expect(shown.dispatch).toMatchObject({ id: bob, runId: run })

    // The second half of the block's instruction: the Run receipt is what says whether a Board is
    // usable, and `boardEnabled: true` here is a measured field, not an assumption.
    const receipt = resultOf(
      await h.call('orchestration.runShow', { id: shown.dispatch.runId }, OTHER)
    ) as {
      run: { id: string; boardEnabled: boolean }
    }
    expect(receipt.run).toMatchObject({ id: run, boardEnabled: true })
  })

  it('reports boardEnabled: false for a Board-off Run instead of a missing field', async () => {
    const h = strictCoordinatorHarness(false)
    const offRun = createBoardOffTestRun(h.db)
    // Register the harness for teardown immediately: a failed assertion below must still close the DB.
    chain = { h, run: offRun, alice: '', bob: '' }
    const workerAuthority = authorityOf(h, WORKER)
    insertBoardDispatch(h.db, {
      runId: offRun,
      handle: WORKER,
      paneKey: workerAuthority.paneKey ?? '',
      launchTokenHash: workerAuthority.launchTokenHash ?? '',
      processIncarnation: workerAuthority.processIncarnation ?? '',
      hostScope: { kind: 'local', hostId: 'local' }
    })

    // A configured Board-off Peer Run (the OFF arm's shape) reports `false`, which is a decision, not
    // the missing field the block tells a Worker to report rather than read as OFF.
    const receipt = resultOf(await h.call('orchestration.runShow', { id: offRun }, WORKER)) as {
      run: { boardEnabled: boolean; boardConfigHash: string | null }
    }
    expect(receipt.run.boardEnabled).toBe(false)
    expect(receipt.run.boardConfigHash).toEqual(expect.any(String))

    // On that same Run the member verbs answer `board_disabled`, never an empty page.
    expect(
      await h.call(
        'orchestration.boardPost',
        { run: offRun, from: WORKER, title: 't', body: 'b' },
        WORKER
      )
    ).toMatchObject({ ok: false, error: { code: 'board_disabled' } })
    expect(
      await h.call('orchestration.boardList', { run: offRun, from: WORKER }, WORKER)
    ).toMatchObject({ ok: false, error: { code: 'board_disabled' } })
    // The audited body read is a third member path: OFF must refuse it too, not just the writes.
    expect(
      await h.call(
        'orchestration.boardRead',
        { run: offRun, from: WORKER, post: 'bpost_unknown' },
        WORKER
      )
    ).toMatchObject({ ok: false, error: { code: 'board_disabled' } })
    expect(accessRows(h, offRun)).toHaveLength(0)
  })

  it('keeps the states apart: closed refuses writes, revocation fences the reader', async () => {
    chain = buildChain()
    const { h, run, bob } = chain
    resultOf(
      await h.call('orchestration.boardPost', { run, from: WORKER, title: 't', body: 'b' }, WORKER)
    )

    resultOf(await h.call('orchestration.boardClose', { run, from: COORD }, COORD))
    expect(
      await h.call(
        'orchestration.boardPost',
        { run, from: WORKER, title: 't2', body: 'b2' },
        WORKER
      )
    ).toMatchObject({ ok: false, error: { code: 'board_closed' } })
    expect(await h.call('orchestration.boardList', { run, from: OTHER }, OTHER)).toMatchObject({
      ok: false,
      error: { code: 'board_closed' }
    })
    // Inspection stays readable on a closed Board, and still costs no access row.
    const closed = resultOf(
      await h.call('orchestration.boardInspect', { run, from: COORD }, COORD)
    ) as { counts: { closedAt: string | null; accessCount: number } }
    expect(closed.counts.closedAt).not.toBeNull()
    expect(closed.counts.accessCount).toBe(0)
    expect(accessRows(h, run)).toHaveLength(0)

    const revoked = resultOf(
      await h.call(
        'orchestration.boardRevokeMember',
        { run, from: COORD, dispatch: bob, reason: 'cutoff' },
        COORD
      )
    ) as { changed: boolean }
    expect(revoked.changed).toBe(true)
    // The fence outranks the close in the member path: a revoked member is told that, not "closed".
    expect(await h.call('orchestration.boardList', { run, from: OTHER }, OTHER)).toMatchObject({
      ok: false,
      error: { code: 'board_member_revoked' }
    })
    // A revocation is checked before the role split, so the member cannot reach the observer verbs
    // either — the refusal is the fence, and no content or access row is produced.
    expect(await h.call('orchestration.boardInspect', { run, from: OTHER }, OTHER)).toMatchObject({
      ok: false,
      error: { code: 'board_member_revoked' }
    })
    expect(accessRows(h, run)).toHaveLength(0)
  })
})
