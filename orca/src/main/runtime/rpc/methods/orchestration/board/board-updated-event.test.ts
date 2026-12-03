import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { RuntimeClientEvent } from '../../../../../../shared/runtime-client-events'
import { COORD, WORKER, strictCoordinatorHarness } from '../../../strict-coordinator-test-fixture'
import { resultOf } from '../../../orchestration-session-caller-test-fixture'
import { boardRowCounts } from '../../../../orchestration/db/board/board-test-fixture'
import { createBoardRun, type BoardRpcHarness } from './board-rpc-test-fixture'

/**
 * `orchestration.board.updated` — the commit-time hint, and the observer/version rules it rides with
 * (issue #138 / D3, record §5.4 + §5.7).
 *
 * Three properties are load-bearing and each has a way to be wrong that a unit test can catch:
 *   * one hint per committed mutation, after commit, never for a replay or an idempotent repeat;
 *   * no content and no terminal side effect — a hint is not a wakeup;
 *   * the observer path is proof-less by design, and it still cannot be used to read as a member or to
 *     manufacture an access row.
 */

/**
 * Typed view of a fixture receipt.
 *
 * `resultOf`/`h.call` answer `Record<string, unknown>` / `unknown`, which is the point: a test must not
 * assume a shape the handler did not promise. The generic below is the single place this file names the
 * fields it reads, so the assertion is one line with one rationale instead of one per call site.
 */
function receipt<T>(value: unknown): T {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: static test fixtures; T only names fields this test reads and no untrusted input crosses it.
  return value as T
}

describe('orchestration.board.updated', () => {
  let h: BoardRpcHarness
  let runId: string
  let memberDispatchId: string
  let events: RuntimeClientEvent[]
  let stopListening: () => void

  beforeEach(() => {
    h = strictCoordinatorHarness(false)
    ;({ runId, memberDispatchId } = createBoardRun(h))
    events = []
    stopListening = h.runtime.onClientEvent((event) => {
      if (event.type === 'orchestration.board.updated') {
        events.push(event)
      }
    })
  })
  afterEach(() => {
    stopListening()
    h.close()
  })

  const hints = () =>
    events.filter((event) => event.type === 'orchestration.board.updated')

  it('emits one hint per committed post, list, read, close and revocation', async () => {
    const posted = receipt<{ post: { postId: string; seq: number }; revision: number }>(
      resultOf(
        await h.call(
          'orchestration.boardPost',
          { run: runId, from: WORKER, title: 'wave-2 result', body: 'body' },
          WORKER
        )
      )
    )
    expect(hints()).toEqual([
      {
        type: 'orchestration.board.updated',
        runId,
        revision: posted.revision,
        latestPostSeq: 1,
        latestAccessSeq: 0
      }
    ])

    const listed = receipt<{ revision: number }>(
      resultOf(await h.call('orchestration.boardList', { run: runId, from: WORKER }, WORKER))
    )
    const read = receipt<{ revision: number }>(
      resultOf(
        await h.call(
          'orchestration.boardRead',
          { run: runId, from: WORKER, post: posted.post.postId },
          WORKER
        )
      )
    )
    expect(hints().map((event) => event.revision)).toEqual([
      posted.revision,
      listed.revision,
      read.revision
    ])
    expect(hints().at(-1)).toMatchObject({ latestPostSeq: 1, latestAccessSeq: 2 })

    const closed = receipt<{ revision: number }>(
      resultOf(await h.call('orchestration.boardClose', { run: runId, from: COORD }, COORD))
    )
    const revoked = receipt<{ revision: number }>(
      resultOf(
        await h.call(
          'orchestration.boardRevokeMember',
          { run: runId, from: COORD, dispatch: memberDispatchId, reason: 'cutoff' },
          COORD
        )
      )
    )
    expect(hints().map((event) => event.revision)).toEqual([
      posted.revision,
      listed.revision,
      read.revision,
      closed.revision,
      revoked.revision
    ])
  })

  it('carries no title, body or post id, so a hint is never content', async () => {
    const posted = receipt<{ post: { postId: string } }>(
      resultOf(
        await h.call(
          'orchestration.boardPost',
          { run: runId, from: WORKER, title: 'secret title', body: 'secret body' },
          WORKER
        )
      )
    )

    const [hint] = hints()
    expect(Object.keys(hint).sort()).toEqual([
      'latestAccessSeq',
      'latestPostSeq',
      'revision',
      'runId',
      'type'
    ])
    expect(JSON.stringify(hint)).not.toContain('secret')
    expect(JSON.stringify(hint)).not.toContain(posted.post.postId)
  })

  it('emits nothing for a replayed read, an idempotent close or a repeated revocation', async () => {
    const posted = receipt<{ post: { postId: string } }>(
      resultOf(
        await h.call(
          'orchestration.boardPost',
          { run: runId, from: WORKER, title: 't', body: 'b' },
          WORKER
        )
      )
    )
    events = []

    // Same request id: the executor re-invokes the descriptor handler, which rebuilds and returns.
    await h.call('orchestration.boardList', { run: runId, from: WORKER }, WORKER, 'req-list-1')
    const afterFirstRead = hints().length
    await h.call('orchestration.boardList', { run: runId, from: WORKER }, WORKER, 'req-list-1')
    expect(hints()).toHaveLength(afterFirstRead)
    expect(afterFirstRead).toBe(1)

    await h.call('orchestration.boardClose', { run: runId, from: COORD }, COORD)
    const afterClose = hints().length
    const repeatedClose = receipt<{ changed: boolean }>(
      resultOf(await h.call('orchestration.boardClose', { run: runId, from: COORD }, COORD))
    )
    expect(repeatedClose.changed).toBe(false)
    expect(hints()).toHaveLength(afterClose)

    await h.call(
      'orchestration.boardRevokeMember',
      { run: runId, from: COORD, dispatch: memberDispatchId, reason: 'cutoff' },
      COORD
    )
    const afterRevoke = hints().length
    const repeatedRevoke = receipt<{ changed: boolean }>(
      resultOf(
        await h.call(
          'orchestration.boardRevokeMember',
          { run: runId, from: COORD, dispatch: memberDispatchId, reason: 'cutoff' },
          COORD
        )
      )
    )
    expect(repeatedRevoke.changed).toBe(false)
    expect(hints()).toHaveLength(afterRevoke)

    // And the audited read really happened once: one access row for two identical requests.
    expect(boardRowCounts(h.db, runId).accesses).toBe(1)
    expect(posted.post.postId).toBeTruthy()
  })

  it('writes no terminal input, raises no attention and wakes no mailbox', async () => {
    await h.call(
      'orchestration.boardPost',
      { run: runId, from: WORKER, title: 't', body: 'b' },
      WORKER
    )
    await h.call('orchestration.boardList', { run: runId, from: WORKER }, WORKER)
    await h.call('orchestration.boardInspect', { run: runId }, undefined)
    await h.call('orchestration.boardClose', { run: runId, from: COORD }, COORD)

    expect(h.rawSend).not.toHaveBeenCalled()
    expect(h.nudge).not.toHaveBeenCalled()
    expect(hints().length).toBeGreaterThan(0)
  })

  it('lets a proof-less control-plane caller inspect and export exactly like an observer', async () => {
    await h.call(
      'orchestration.boardPost',
      { run: runId, from: WORKER, title: 't', body: 'b' },
      WORKER
    )
    const before = boardRowCounts(h.db, runId)

    const inspected = receipt<{ counts: { revision: number; postCount: number } }>(
      resultOf(await h.call('orchestration.boardInspect', { run: runId }, undefined))
    )
    const exported = receipt<{ snapshot: { ref: string }; posts: unknown[] }>(
      resultOf(await h.call('orchestration.boardExport', { run: runId, kind: 'posts' }, undefined))
    )

    expect(inspected.counts.postCount).toBe(1)
    expect(exported.posts).toHaveLength(1)
    expect(exported.snapshot.ref).toMatch(/^bsnap1\./)
    // Read-only: inspection and export create no access row (§5.4).
    expect(boardRowCounts(h.db, runId)).toEqual(before)
  })

  it('refuses a proof-less caller on a member method instead of serving unaudited content', async () => {
    await h.call(
      'orchestration.boardPost',
      { run: runId, from: WORKER, title: 't', body: 'b' },
      WORKER
    )
    const before = boardRowCounts(h.db, runId)
    const response = receipt<{ ok: boolean; error?: { code: string } }>(
      await h.call('orchestration.boardList', { run: runId }, undefined)
    )

    expect(response).toMatchObject({
      ok: false,
      error: { code: 'board_observer_required', data: { resolved: 'observer' } }
    })
    expect(boardRowCounts(h.db, runId)).toEqual(before)
  })

  it('refuses a declared --from that carries no live proof, rather than reading as an observer', async () => {
    const response = receipt<{ ok: boolean; error?: { code: string } }>(
      await h.call('orchestration.boardInspect', { run: runId, from: WORKER }, undefined)
    )
    expect(response).toMatchObject({ ok: false })
    expect(response.error?.code).not.toBe('board_observer_required')
  })

  it('lets a client that lost a hint detect the gap from the authoritative revision', async () => {
    await h.call(
      'orchestration.boardPost',
      { run: runId, from: WORKER, title: 'first', body: 'b' },
      WORKER
    )
    const lastSeen = hints().at(-1)!.revision
    // Simulate a dropped hint: the client keeps `lastSeen` while the Board moves on.
    events = []
    await h.call(
      'orchestration.boardPost',
      { run: runId, from: WORKER, title: 'second', body: 'b' },
      WORKER
    )
    const inspected = receipt<{ counts: { revision: number; postCount: number } }>(
      resultOf(await h.call('orchestration.boardInspect', { run: runId }, undefined))
    )

    expect(inspected.counts.revision).toBeGreaterThan(lastSeen)
    expect(inspected.counts.postCount).toBe(2)
  })
})
