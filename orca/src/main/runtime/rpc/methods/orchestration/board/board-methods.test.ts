import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  COORD,
  OPERATOR,
  OTHER,
  WORKER,
  strictCoordinatorHarness
} from '../../../strict-coordinator-test-fixture'
import { resultOf } from '../../../orchestration-session-caller-test-fixture'
import {
  FROZEN_BOARD_LIMITS,
  boardRowCounts,
  insertBoardRow
} from '../../../../orchestration/db/board/board-test-fixture'
import {
  authorityOf,
  createBoardRun,
  createBoardlessRun,
  type BoardRpcHarness
} from './board-rpc-test-fixture'

/** A member posting on its own Run, on both kinds of Run (§5.1 + Decision D4). */
describe.each([
  { kind: 'ordinary', strict: false },
  { kind: 'strict', strict: true }
])('board member methods on a $kind Run', ({ strict }) => {
  let h: BoardRpcHarness
  let run: string
  beforeEach(() => {
    h = strictCoordinatorHarness(false)
    run = createBoardRun(h, { strict }).runId
  })
  afterEach(() => h.close())

  it('lets a member post, list and read its own Run, and audits the two reads', async () => {
    const posted = resultOf(
      await h.call(
        'orchestration.boardPost',
        { run, from: WORKER, title: ' wave 2 ', body: 'the body', tag: ['notes', 'notes2'] },
        WORKER
      )
    ) as { post: { postId: string; seq: number; title: string; tags: string[] }; revision: number }
    expect(posted.post).toMatchObject({ seq: 1, title: 'wave 2', tags: ['notes', 'notes2'] })
    expect(posted.revision).toBeGreaterThan(0)

    const listed = resultOf(
      await h.call('orchestration.boardList', { run, from: WORKER }, WORKER)
    ) as {
      page: { posts: { postId: string }[]; nextSince: number; highWater: number; hasMore: boolean }
      access: { accessId: string; accessSeq: number; operation: string }
    }
    expect(listed.page.posts.map((post) => post.postId)).toEqual([posted.post.postId])
    expect(listed.page).toMatchObject({ nextSince: 1, highWater: 1, hasMore: false })
    expect(listed.access.operation).toBe('list')

    const read = resultOf(
      await h.call(
        'orchestration.boardRead',
        { run, from: WORKER, post: posted.post.postId },
        WORKER
      )
    ) as { post: { body: string }; access: { operation: string } }
    expect(read.post.body).toBe('the body')
    expect(read.access.operation).toBe('read')

    // Two member reads, two audit rows: the reads are mutations, the rows are the audit.
    expect(boardRowCounts(h.db, run)).toEqual({ posts: 1, accesses: 2, revocations: 0 })
  })

  it('refuses the Run owner on a member method and a member on the observer methods', async () => {
    // The owner is not a member (§5.1: the controller pane is never its own Worker).
    expect(
      await h.call('orchestration.boardPost', { run, from: COORD, title: 't', body: 'b' }, COORD)
    ).toMatchObject({
      ok: false,
      error: { code: 'board_observer_required', data: { resolved: 'observer' } }
    })

    // A member cannot silently take the observer role and read without an audit row (§5.4 row 3).
    for (const method of ['orchestration.boardInspect', 'orchestration.boardExport'] as const) {
      const params =
        method === 'orchestration.boardInspect'
          ? { run, from: WORKER }
          : { run, from: WORKER, kind: 'posts' }
      expect(await h.call(method, params, WORKER)).toMatchObject({
        ok: false,
        error: { code: 'board_observer_required', data: { dispatchId: expect.any(String) } }
      })
    }
    expect(boardRowCounts(h.db, run)).toEqual({ posts: 0, accesses: 0, revocations: 0 })
  })

  it('refuses a caller that is an active Dispatch of another Run', async () => {
    const other = createBoardRun(h, { withMember: false }).runId
    const response = await h.call('orchestration.boardList', { run: other, from: WORKER }, WORKER)
    if (strict) {
      // On a strict Run the admission fence runs before the Board predicate, so the refusal is the
      // strict one: the Worker named a Run that is not its own.
      expect(response).toMatchObject({ ok: false, error: { code: 'strict_coordinator_required' } })
    } else {
      expect(response).toMatchObject({
        ok: false,
        error: { code: 'board_run_mismatch', data: { runId: other, dispatchRunId: run } }
      })
    }
  })

  it('refuses a Run with no enabled Board', async () => {
    const plain = createBoardlessRun(h)
    const response = await h.call('orchestration.boardList', { run: plain, from: WORKER }, WORKER)
    if (strict) {
      // Same ordering as above: the Worker naming a foreign Run is fenced first.
      expect(response).toMatchObject({ ok: false, error: { code: 'strict_coordinator_required' } })
    } else {
      expect(response).toMatchObject({
        ok: false,
        error: { code: 'board_disabled', data: { runId: plain } }
      })
    }
  })

  it('lets the owner inspect and export, and creates no access row for either', async () => {
    await h.call('orchestration.boardPost', { run, from: WORKER, title: 't', body: 'body' }, WORKER)
    const inspected = resultOf(
      await h.call('orchestration.boardInspect', { run, from: COORD }, COORD)
    ) as { counts: { postCount: number }; page: { posts: unknown[] } }
    expect(inspected.counts.postCount).toBe(1)
    expect(inspected.page.posts).toHaveLength(1)

    const exported = resultOf(
      await h.call('orchestration.boardExport', { run, from: COORD, kind: 'posts' }, COORD)
    ) as { snapshot: { ref: string }; posts: { body: string }[]; counts: { postCount: number } }
    expect(exported.posts).toEqual([expect.objectContaining({ body: 'body' })])
    expect(exported.snapshot.ref).toEqual(expect.any(String))

    // Inspect and export are read-only: the only access row is the member post's, and there is none.
    expect(boardRowCounts(h.db, run)).toEqual({ posts: 1, accesses: 0, revocations: 0 })
  })

  it('closes and revokes as the owner, idempotently, and then refuses member writes', async () => {
    const closed = resultOf(
      await h.call('orchestration.boardClose', { run, from: COORD }, COORD)
    ) as { closedAt: string; changed: boolean }
    expect(closed.changed).toBe(true)
    const again = resultOf(
      await h.call('orchestration.boardClose', { run, from: COORD }, COORD)
    ) as { closedAt: string; changed: boolean }
    expect(again).toMatchObject({ closedAt: closed.closedAt, changed: false })

    // A closed Board keeps inspection readable and refuses new member content.
    expect(
      resultOf(await h.call('orchestration.boardInspect', { run, from: COORD }, COORD))
    ).toMatchObject({ counts: { closedAt: closed.closedAt } })
    expect(
      await h.call('orchestration.boardPost', { run, from: WORKER, title: 't', body: 'b' }, WORKER)
    ).toMatchObject({ ok: false, error: { code: 'board_closed' } })
  })
})

describe('board owner-only methods', () => {
  let h: BoardRpcHarness
  afterEach(() => h.close())

  it('refuses a foreign caller with board_owner_required on an ordinary Run', async () => {
    h = strictCoordinatorHarness(false)
    const run = createBoardRun(h).runId
    expect(
      await h.call('orchestration.boardClose', { run, from: OPERATOR }, OPERATOR)
    ).toMatchObject({ ok: false, error: { code: 'board_owner_required', data: { runId: run } } })
    expect(
      await h.call(
        'orchestration.boardRevokeMember',
        { run, from: OPERATOR, dispatch: 'ctx_x', reason: 'r' },
        OPERATOR
      )
    ).toMatchObject({ ok: false, error: { code: 'board_owner_required' } })
    expect(boardRowCounts(h.db, run)).toEqual({ posts: 0, accesses: 0, revocations: 0 })
  })

  it('reads --body-file on the runtime host and refuses an oversized one before buffering it', async () => {
    h = strictCoordinatorHarness(false)
    const run = createBoardRun(h).runId
    const dir = mkdtempSync(join(tmpdir(), 'orca-board-body-'))
    const small = join(dir, 'small.md')
    const large = join(dir, 'large.md')
    writeFileSync(small, 'from a file')
    // The bound is the frozen `bodyMaxBytes`; a quota may not be shrunk for a test (P1-1 verifies the
    // record), so the file is one byte over the real limit.
    const limit = FROZEN_BOARD_LIMITS.bodyMaxBytes
    writeFileSync(large, 'x'.repeat(limit + 1))

    const posted = resultOf(
      await h.call(
        'orchestration.boardPost',
        { run, from: WORKER, title: 't', bodyFile: small },
        WORKER
      )
    ) as { post: { bodyBytes: number } }
    expect(posted.post.bodyBytes).toBe(11)

    expect(
      await h.call(
        'orchestration.boardPost',
        { run, from: WORKER, title: 't', bodyFile: large },
        WORKER
      )
    ).toMatchObject({
      ok: false,
      error: {
        code: 'board_quota_exceeded',
        data: { bound: 'bodyMaxBytes', limit }
      }
    })
    expect(
      await h.call(
        'orchestration.boardPost',
        { run, from: WORKER, title: 't', bodyFile: join(dir, 'nope') },
        WORKER
      )
    ).toMatchObject({ ok: false, error: { code: 'invalid_argument' } })
    rmSync(dir, { recursive: true, force: true })
  })

  it('surfaces the record-level refusal for a damaged Board configuration over the dispatcher', async () => {
    h = strictCoordinatorHarness(false)
    // A damaged record can only be the *first* configuration of a Run: the receipt row is immutable and
    // the counter row refuses a second insert (review B1). Truncated receipt, nothing for the read-back
    // to compare, so the record-level refusal is the only thing that can stop the admission.
    const runId = h.db.createRun({
      objective: 'run whose board record is damaged',
      coordinatorHandle: COORD,
      coordinatorPaneKey: authorityOf(h, COORD).paneKey ?? ''
    }).id
    h.db.db
      .prepare(
        `INSERT INTO orchestration_board_configs (run_id, config_hash, receipt, created_at)
         VALUES (?, 'deadbeef', '{"schemaVersion":1,"boardEnabled":true}', datetime('now'))`
      )
      .run(runId)
    insertBoardRow(h.db, runId)

    // Over the real dispatcher: without the code in `STRUCTURED_RUNTIME_PASSTHROUGH_CODES` this arrives
    // as `runtime_error` with prose, which is the whole fail-closed path being invisible to a client.
    expect(
      await h.call('orchestration.boardInspect', { run: runId, from: COORD }, COORD)
    ).toMatchObject({
      ok: false,
      error: { code: 'start_grant_board_config_invalid', data: { runId } }
    })
    expect(boardRowCounts(h.db, runId)).toEqual({ posts: 0, accesses: 0, revocations: 0 })
  })

  it('refuses the observer methods on a Run with no Board, whichever Run kind owns it', async () => {
    h = strictCoordinatorHarness(false)
    const plain = createBoardlessRun(h)
    // `boardInspect` is not a durable mutation, so the strict fence does not pre-empt the predicate:
    // this is the `board_disabled` code path on a caller with no Board at all.
    expect(
      await h.call('orchestration.boardInspect', { run: plain, from: COORD }, COORD)
    ).toMatchObject({ ok: false, error: { code: 'board_disabled', data: { runId: plain } } })
  })

  it('refuses a non-pinned terminal on a strict Run with the strict refusal', async () => {
    h = strictCoordinatorHarness(false)
    const run = createBoardRun(h, { strict: true }).runId
    // On a strict Run the pin is the owner predicate, so the refusal is the existing strict code.
    expect(await h.call('orchestration.boardClose', { run, from: OTHER }, OTHER)).toMatchObject({
      ok: false,
      error: { code: 'strict_coordinator_required' }
    })
  })

  it('revokes a member: the next call is refused and the revocation repeats idempotently', async () => {
    h = strictCoordinatorHarness(false)
    const board = createBoardRun(h, { strict: true })
    const first = resultOf(
      await h.call(
        'orchestration.boardRevokeMember',
        { run: board.runId, from: COORD, dispatch: board.memberDispatchId, reason: 'cutoff' },
        COORD
      )
    ) as { changed: boolean; revocation: { dispatchId: string; reason: string } }
    expect(first.changed).toBe(true)
    expect(first.revocation).toMatchObject({
      dispatchId: board.memberDispatchId,
      reason: 'cutoff'
    })

    expect(
      await h.call('orchestration.boardList', { run: board.runId, from: WORKER }, WORKER)
    ).toMatchObject({
      ok: false,
      error: { code: 'board_member_revoked', data: { dispatchId: board.memberDispatchId } }
    })

    const repeat = resultOf(
      await h.call(
        'orchestration.boardRevokeMember',
        { run: board.runId, from: COORD, dispatch: board.memberDispatchId, reason: 'cutoff' },
        COORD
      )
    ) as { changed: boolean }
    expect(repeat.changed).toBe(false)
  })

  it('requires live caller proof, not a --from handle', async () => {
    h = strictCoordinatorHarness(false)
    const run = createBoardRun(h).runId
    expect(await h.call('orchestration.boardList', { run, from: WORKER })).toMatchObject({
      ok: false,
      error: { code: 'strict_coordinator_required' }
    })
    expect(await h.call('orchestration.boardClose', { run, from: COORD })).toMatchObject({
      ok: false,
      error: { code: 'strict_coordinator_required' }
    })
  })
})
