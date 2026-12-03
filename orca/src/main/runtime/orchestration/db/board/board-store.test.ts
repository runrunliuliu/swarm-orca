import { afterEach, describe, expect, it } from 'vitest'
import type { OrchestrationDb } from '../orchestration-db'
import {
  appendBoardAccess,
  appendBoardPost,
  boardCounts,
  boardExportPage,
  closeBoard,
  listBoardPosts,
  readBoardAdminState,
  readBoardPost,
  revokeBoardMember
} from './board-store'
import type { BoardAccessAppendInput } from './board-store'
import type { BoardAuthor } from './board-types'
import {
  addBoardDispatch,
  boardRowCounts,
  createBoardOffTestRun,
  createBoardTestRun,
  createBoardlessTestRun,
  FROZEN_BOARD_LIMITS,
  insertBoardRow,
  openMemoryBoardDatabase,
  readBoardRow,
  refusalOf,
  writeBoardConfigRow
} from './board-test-fixture'
import { seedBoardPosts } from './board-test-seed'

describe('Board store', () => {
  let db: OrchestrationDb | undefined

  afterEach(() => {
    db?.close()
    db = undefined
  })

  function open(): OrchestrationDb {
    db = openMemoryBoardDatabase()
    return db
  }

  it('round-trips a post through append, metadata list and full read', () => {
    const database = open()
    const runId = createBoardTestRun(database).runId
    const author = addAuthor(database, runId)

    const appended = appendBoardPost(database, {
      runId,
      author,
      title: '  first finding  ',
      body: 'the body',
      tags: ['parser', 'bug']
    })

    expect(appended.post).toMatchObject({
      runId,
      seq: 1,
      authorDispatchId: author.dispatchId,
      authorTerminalId: author.terminalId,
      title: 'first finding',
      tags: ['parser', 'bug'],
      bodyBytes: 8
    })
    expect(appended.post.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/)
    expect(appended.revision).toBe(1)

    const page = listBoardPosts(database, { runId })
    expect(page.posts).toEqual([appended.post])
    expect(page.nextSince).toBe(1)
    expect(page.hasMore).toBe(false)
    expect(page.highWater).toBe(1)

    expect(readBoardPost(database, runId, appended.post.postId)).toEqual({
      ...appended.post,
      body: 'the body'
    })
  })

  it('allocates a contiguous, never reused sequence and keeps counters exact', () => {
    const database = open()
    const runId = createBoardTestRun(database).runId
    const author = addAuthor(database, runId)

    const seqs = [0, 1, 2, 3, 4].map(
      (index) =>
        appendBoardPost(database, { runId, author, title: `post ${index}`, body: 'body' }).post.seq
    )

    expect(seqs).toEqual([1, 2, 3, 4, 5])
    expect(readBoardRow(database, runId)).toMatchObject({
      next_post_seq: 5,
      post_count: 5,
      body_bytes_total: 20,
      revision: 5,
      next_access_seq: 0,
      access_count: 0
    })
  })

  it('returns metadata only from a list page', () => {
    const database = open()
    const runId = createBoardTestRun(database).runId
    appendBoardPost(database, {
      runId,
      author: addAuthor(database, runId),
      title: 'metadata only',
      body: 'secret body'
    })

    const [entry] = listBoardPosts(database, { runId }).posts
    expect(entry).not.toHaveProperty('body')
    expect(Object.keys(entry).sort()).toEqual(
      [
        'authorDispatchId',
        'authorTerminalId',
        'bodyBytes',
        'createdAt',
        'postId',
        'runId',
        'seq',
        'tags',
        'title'
      ].sort()
    )
  })

  it('walks since/limit/hasMore and clamps the limit to the frozen Board row maximum', () => {
    const database = open()
    const runId = createBoardTestRun(database).runId
    // The bounds are frozen (§4.1) and the record is verified, so a page longer than the default is
    // seeded directly rather than by shrinking `listDefaultLimit`.
    const author = addAuthor(database, runId)
    seedBoardPosts(database, runId, 205, { dispatchId: author.dispatchId })

    const first = listBoardPosts(database, { runId })
    expect(first.posts).toHaveLength(FROZEN_BOARD_LIMITS.listDefaultLimit)
    expect(first.posts.map((post) => post.seq).slice(0, 2)).toEqual([1, 2])
    expect(first.nextSince).toBe(FROZEN_BOARD_LIMITS.listDefaultLimit)
    expect(first.hasMore).toBe(true)
    expect(first.highWater).toBe(205)

    const second = listBoardPosts(database, { runId, since: first.nextSince })
    expect(second.posts[0].seq).toBe(51)
    expect(second.hasMore).toBe(true)

    expect(listBoardPosts(database, { runId, limit: 999 }).posts).toHaveLength(
      FROZEN_BOARD_LIMITS.listMaxLimit
    )
    expect(listBoardPosts(database, { runId, since: 205 }).posts).toEqual([])
    expect(listBoardPosts(database, { runId, since: 205 }).nextSince).toBe(205)
  })

  it('filters by tag and author without changing the cursor meaning', () => {
    const database = open()
    const runId = createBoardTestRun(database).runId
    const author = addAuthor(database, runId)
    const other = addAuthor(database, runId, 'ctx_other')
    appendBoardPost(database, { runId, author, title: 'a', body: 'b', tags: ['parser'] })
    appendBoardPost(database, { runId, author, title: 'c', body: 'd', tags: ['ui'] })
    appendBoardPost(database, { runId, author: other, title: 'e', body: 'f', tags: ['parser'] })

    expect(listBoardPosts(database, { runId, tag: 'parser' }).posts.map((p) => p.seq)).toEqual([
      1, 3
    ])
    expect(
      listBoardPosts(database, { runId, author: other.dispatchId }).posts.map((p) => p.seq)
    ).toEqual([3])
    expect(listBoardPosts(database, { runId, tag: 'parser', since: 1 }).posts).toHaveLength(1)
  })

  it('keeps Runs isolated: a foreign post is a run mismatch and a foreign list is empty', () => {
    const database = open()
    const first = createBoardTestRun(database, { objective: 'first' }).runId
    const second = createBoardTestRun(database, {
      objective: 'second',
      handle: 'term_second',
      paneKey: 'tab_second:leaf_second'
    }).runId
    const post = appendBoardPost(database, {
      runId: first,
      author: addAuthor(database, first),
      title: 'scoped',
      body: 'b'
    })

    expect(listBoardPosts(database, { runId: second }).posts).toEqual([])
    expect(refusalOf(() => readBoardPost(database, second, post.post.postId))).toMatchObject({
      code: 'board_run_mismatch',
      data: { runId: second, postId: post.post.postId }
    })
    // Unknown and foreign must be indistinguishable, so the refusal above is also the unknown case.
    expect(refusalOf(() => readBoardPost(database, second, 'bpost_unknown'))).toMatchObject({
      code: 'board_run_mismatch'
    })
  })

  it('refuses a Board-less or Board-off Run with board_disabled and writes nothing', () => {
    const database = open()
    const boardless = createBoardlessTestRun(database)
    const boardOff = createBoardOffTestRun(database)

    for (const runId of [boardless, boardOff]) {
      const author = { dispatchId: 'ctx_author', terminalId: 'term_author' }
      expect(
        refusalOf(() => appendBoardPost(database, { runId, author, title: 't', body: 'b' }))
      ).toMatchObject({ code: 'board_disabled', data: { runId } })
      expect(refusalOf(() => listBoardPosts(database, { runId }))).toMatchObject({
        code: 'board_disabled'
      })
      expect(readBoardAdminState(database, runId)?.board.post_count ?? 0).toBe(0)
      expect(boardRowCounts(database, runId)).toEqual({ posts: 0, accesses: 0, revocations: 0 })
    }
    expect(readBoardAdminState(database, boardless)).toBeUndefined()
    // A Board-off Peer Run still owns its rows: disabled is a configuration state, not a missing row.
    expect(readBoardAdminState(database, boardOff)?.board.post_count).toBe(0)
  })

  it('closes one-way: later writes are board_closed, reads stay available, repeat is idempotent', () => {
    const database = open()
    const runId = createBoardTestRun(database).runId
    const author = addAuthor(database, runId)
    const post = appendBoardPost(database, { runId, author, title: 'before close', body: 'b' })

    const closed = closeBoard(database, {
      runId,
      authority: { role: 'run_owner', terminalHandle: 'term_coordinator' }
    })
    expect(closed.changed).toBe(true)
    expect(closed.closedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/)

    const again = closeBoard(database, {
      runId,
      authority: { role: 'run_owner', terminalHandle: 'term_coordinator' }
    })
    expect(again).toEqual({ closedAt: closed.closedAt, revision: closed.revision, changed: false })

    const before = boardRowCounts(database, runId)
    expect(
      refusalOf(() => appendBoardPost(database, { runId, author, title: 'after close', body: 'b' }))
    ).toMatchObject({ code: 'board_closed', data: { runId, closedAt: closed.closedAt } })
    expect(boardRowCounts(database, runId)).toEqual(before)
    expect(readBoardRow(database, runId).revision).toBe(closed.revision)

    // A closed Board is still inspectable (§3.4): the read primitive does not refuse.
    expect(listBoardPosts(database, { runId }).posts.map((entry) => entry.postId)).toEqual([
      post.post.postId
    ])
    expect(readBoardPost(database, runId, post.post.postId).body).toBe('b')
  })

  it('serves an export traversal that started before boardClose and refuses new member writes', () => {
    const database = open()
    const runId = createBoardTestRun(database).runId
    const author = addAuthor(database, runId)
    appendBoardPost(database, { runId, author, title: 'in the snapshot', body: 'b' })

    const started = boardExportPage(database, { runId, kind: 'posts', limit: 1 })
    expect(started.snapshot.closedAt).toBeNull()

    const closed = closeBoard(database, {
      runId,
      authority: { role: 'run_owner', terminalHandle: 'term_coordinator' }
    })

    // The traversal keeps its snapshot: same high-water, no closedAt, same rows.
    const resumed = boardExportPage(database, {
      runId,
      kind: 'posts',
      snapshotRef: started.snapshot.ref,
      cursor: started.nextCursor,
      limit: 1
    })
    expect(resumed.snapshot.closedAt).toBeNull()
    expect(resumed.snapshot.postHighWater).toBe(started.snapshot.postHighWater)
    expect(resumed.posts).toEqual([])
    expect(resumed.hasMore).toBe(false)

    // A new traversal sees the close, and member writes are refused.
    const fresh = boardExportPage(database, { runId, kind: 'posts', limit: 1 })
    expect(fresh.snapshot.closedAt).toBe(closed.closedAt)
    expect(
      refusalOf(() => appendBoardPost(database, { runId, author, title: 't', body: 'b' }))
    ).toMatchObject({ code: 'board_closed' })
  })

  it('revokes a member append-only and idempotently without touching Dispatch state', () => {
    const database = open()
    const runId = createBoardTestRun(database).runId
    const member = addAuthor(database, runId, 'ctx_revoked')

    const first = revokeBoardMember(database, {
      runId,
      dispatchId: member.dispatchId,
      authority: { role: 'run_owner', terminalHandle: 'term_coordinator' },
      reason: 'left the roster'
    })
    expect(first.changed).toBe(true)
    expect(first.revocation).toMatchObject({
      run_id: runId,
      dispatch_id: member.dispatchId,
      reason: 'left the roster'
    })
    const revision = readBoardRow(database, runId).revision

    const second = revokeBoardMember(database, {
      runId,
      dispatchId: member.dispatchId,
      authority: { role: 'run_owner', terminalHandle: 'term_coordinator' },
      reason: 'left the roster'
    })
    expect(second).toEqual({ revocation: first.revocation, revision, changed: false })
    expect(readBoardRow(database, runId).revision).toBe(revision)
    expect(boardRowCounts(database, runId).revocations).toBe(1)

    // The revocation alone fences the member: the store never consults Dispatch settlement.
    expect(
      refusalOf(() => appendBoardPost(database, { runId, author: member, title: 't', body: 'b' }))
    ).toMatchObject({
      code: 'board_member_revoked',
      data: { runId, dispatchId: member.dispatchId }
    })
    expect(boardRowCounts(database, runId).posts).toBe(0)
  })

  it('refuses a revocation that names an unknown or another Run dispatch, without advancing revision', () => {
    const database = open()
    const first = createBoardTestRun(database, { objective: 'first' }).runId
    const second = createBoardTestRun(database, {
      objective: 'second',
      handle: 'term_second',
      paneKey: 'tab_second:leaf_second'
    }).runId
    const foreign = addAuthor(database, second, 'ctx_foreign')
    const before = readBoardRow(database, first)

    for (const dispatchId of ['ctx_does_not_exist', foreign.dispatchId]) {
      expect(
        refusalOf(() =>
          revokeBoardMember(database, {
            runId: first,
            dispatchId,
            authority: { role: 'run_owner', terminalHandle: 'term_coordinator' },
            reason: 'typo'
          })
        )
      ).toMatchObject({ code: 'board_run_mismatch', data: { runId: first, dispatchId } })
    }
    expect(boardRowCounts(database, first).revocations).toBe(0)
    expect(readBoardRow(database, first).revision).toBe(before.revision)
  })

  it('refuses a post/access whose author dispatch is not a dispatch of the Run', () => {
    const database = open()
    const first = createBoardTestRun(database, { objective: 'first' }).runId
    const second = createBoardTestRun(database, {
      objective: 'second',
      handle: 'term_second',
      paneKey: 'tab_second:leaf_second'
    }).runId
    const foreign = addAuthor(database, second, 'ctx_foreign')
    const dangling: BoardAuthor = { dispatchId: 'ctx_missing', terminalId: 'term_missing' }

    for (const author of [foreign, dangling]) {
      expect(
        refusalOf(() => appendBoardPost(database, { runId: first, author, title: 't', body: 'b' }))
      ).toMatchObject({
        code: 'board_run_mismatch',
        data: { runId: first, dispatchId: author.dispatchId }
      })
      expect(refusalOf(() => appendBoardAccess(database, listAccess(first, author)))).toMatchObject(
        { code: 'board_run_mismatch' }
      )
    }
    expect(boardRowCounts(database, first)).toEqual({ posts: 0, accesses: 0, revocations: 0 })
    expect(readBoardRow(database, first)).toMatchObject({
      next_post_seq: 0,
      next_access_seq: 0,
      revision: 0
    })
  })

  it('refuses a quota-column UPDATE and a reopen, while counters stay writable', () => {
    const database = open()
    const runId = createBoardTestRun(database).runId

    expect(() =>
      database.db
        .prepare('UPDATE orchestration_boards SET body_max_bytes = 1048576 WHERE run_id = ?')
        .run(runId)
    ).toThrow(/board_config_immutable/)
    expect(() =>
      database.db
        .prepare(
          "UPDATE orchestration_boards SET created_at = '1970-01-01 00:00:00' WHERE run_id = ?"
        )
        .run(runId)
    ).toThrow(/board_config_immutable/)

    const closed = closeBoard(database, {
      runId,
      authority: { role: 'run_owner', terminalHandle: 'term_coordinator' }
    })
    expect(() =>
      database.db
        .prepare('UPDATE orchestration_boards SET closed_at = NULL WHERE run_id = ?')
        .run(runId)
    ).toThrow(/board_config_immutable/)
    expect(readBoardRow(database, runId).closed_at).not.toBeNull()
    expect(closed.changed).toBe(true)

    // The mutable half keeps working: this is what every append does.
    expect(() =>
      database.db
        .prepare('UPDATE orchestration_boards SET post_count = 7, revision = 8 WHERE run_id = ?')
        .run(runId)
    ).not.toThrow()
    expect(readBoardRow(database, runId)).toMatchObject({ post_count: 7, revision: 8 })
  })

  it('refuses a second counter row, a delete and a counter decrease, while normal close/append still work', () => {
    const database = open()
    const runId = createBoardTestRun(database).runId
    const author = addAuthor(database, runId)
    appendBoardPost(database, { runId, author, title: 'before close', body: 'b' })
    const closed = closeBoard(database, {
      runId,
      authority: { role: 'run_owner', terminalHandle: 'term_coordinator' }
    })
    expect(closed.changed).toBe(true)

    // Review B1: `INSERT OR REPLACE` is a delete-then-insert the BEFORE UPDATE trigger cannot see, and a
    // BEFORE DELETE trigger does not intercept it while recursive_triggers is off. The BEFORE INSERT guard
    // is what makes it abort — with every quota column preserved, so the record-level read-back would have
    // nothing to catch.
    const row = readBoardRow(database, runId)
    const columns = Object.keys(row) as (keyof typeof row)[]
    const placeholders = columns.map(() => '?').join(', ')
    const values = columns.map((column) => (column === 'closed_at' ? null : row[column]))
    expect(() =>
      database.db
        .prepare(
          `INSERT OR REPLACE INTO orchestration_boards (${columns.join(', ')}) VALUES (${placeholders})`
        )
        .run(...values)
    ).toThrow(/board_config_immutable/)

    // The closed state survived the attempt and a post is still refused.
    expect(readBoardRow(database, runId).closed_at).toBe(row.closed_at)
    expect(
      refusalOf(() => appendBoardPost(database, { runId, author, title: 't', body: 'b' }))
    ).toMatchObject({ code: 'board_closed' })

    // The row itself cannot be removed, so "delete and re-insert with the quotas intact" is not a way back.
    expect(() =>
      database.db.prepare('DELETE FROM orchestration_boards WHERE run_id = ?').run(runId)
    ).toThrow(/board_config_immutable/)
    expect(readBoardRow(database, runId)).toMatchObject({ post_count: 1, closed_at: row.closed_at })

    // Counters and sequences stay writable but only upwards: a decrease (zeroing included) is refused, so
    // the "used" side of every quota cannot be reset.
    for (const statement of [
      // A decrease from any current value, including from zero (`- 1` covers the columns this Run has
      // not moved, which is what makes the guard independent of the seed state).
      'UPDATE orchestration_boards SET post_count = post_count - 1 WHERE run_id = ?',
      'UPDATE orchestration_boards SET revision = revision - 1 WHERE run_id = ?',
      'UPDATE orchestration_boards SET next_post_seq = next_post_seq - 1 WHERE run_id = ?',
      'UPDATE orchestration_boards SET next_access_seq = next_access_seq - 1 WHERE run_id = ?',
      'UPDATE orchestration_boards SET access_count = access_count - 1 WHERE run_id = ?',
      'UPDATE orchestration_boards SET access_bytes_total = access_bytes_total - 1 WHERE run_id = ?',
      'UPDATE orchestration_boards SET body_bytes_total = body_bytes_total - 1 WHERE run_id = ?',
      // Zeroing a moved counter is the same refusal.
      'UPDATE orchestration_boards SET post_count = 0 WHERE run_id = ?',
      'UPDATE orchestration_boards SET revision = 0 WHERE run_id = ?'
    ]) {
      expect(() => database.db.prepare(statement).run(runId)).toThrow(/board_config_immutable/)
    }
    expect(readBoardRow(database, runId)).toMatchObject({ post_count: 1, next_post_seq: 1 })

    // The two normal paths still work on an untouched Run: an append moves the counters up, close is one-way.
    const openRun = createBoardTestRun(database, {
      objective: 'still appendable',
      handle: 'term_open',
      paneKey: 'tab_open:leaf_open'
    }).runId
    const openAuthor = addAuthor(database, openRun, 'ctx_open_author')
    expect(
      appendBoardPost(database, { runId: openRun, author: openAuthor, title: 't', body: 'b' }).post
        .seq
    ).toBe(1)
    expect(readBoardRow(database, openRun)).toMatchObject({
      post_count: 1,
      next_post_seq: 1,
      revision: 1
    })
    expect(closeBoard(database, { runId: openRun, authority: { role: 'run_owner' } }).changed).toBe(
      true
    )
  })

  it('excludes a revocation committed after the snapshot from that snapshot counts', () => {
    const database = open()
    const runId = createBoardTestRun(database).runId
    const member = addAuthor(database, runId, 'ctx_member')

    const started = boardExportPage(database, { runId, kind: 'posts', limit: 1 })
    expect(started.snapshot.maxRevokedAt).toBeNull()
    expect(started.snapshotCounts).toEqual({ posts: 0, accesses: 0, revocations: 0 })

    revokeBoardMember(database, {
      runId,
      dispatchId: member.dispatchId,
      authority: { role: 'run_owner', terminalHandle: 'term_coordinator' },
      reason: 'cut at the snapshot boundary'
    })

    // The traversal that already started keeps its counts: its revocation high-water is still `null`.
    const resumed = boardExportPage(database, {
      runId,
      kind: 'posts',
      snapshotRef: started.snapshot.ref,
      cursor: started.nextCursor,
      limit: 1
    })
    expect(resumed.snapshot.maxRevokedAt).toBeNull()
    expect(resumed.snapshotCounts).toEqual({ posts: 0, accesses: 0, revocations: 0 })

    // A fresh traversal sees it.
    const fresh = boardExportPage(database, { runId, kind: 'posts', limit: 1 })
    expect(fresh.snapshot.maxRevokedAt).not.toBeNull()
    expect(fresh.snapshotCounts).toEqual({ posts: 0, accesses: 0, revocations: 1 })
  })

  it('refuses admission on a damaged configuration instead of reading it as Board-off', () => {
    const database = open()

    // A receipt that no writer could produce: `boardEnabled` only, no quotas, no membership policy.
    const truncated = database.createRun({
      objective: 'truncated receipt',
      coordinatorHandle: 'term_truncated',
      coordinatorPaneKey: 'tab_truncated:leaf_truncated'
    }).id
    database.db
      .prepare(
        `INSERT INTO orchestration_board_configs (run_id, config_hash, receipt, created_at)
         VALUES (?, 'deadbeef', '{"schemaVersion":1,"boardEnabled":true}', datetime('now'))`
      )
      .run(truncated)
    insertBoardRow(database, truncated)

    // A record whose materialised quota column disagrees with its verified receipt. An INSERT can
    // carry the drift (the immutability trigger guards UPDATE); the receipt check is what catches it.
    const drifted = database.createRun({
      objective: 'drifted row',
      coordinatorHandle: 'term_drifted',
      coordinatorPaneKey: 'tab_drifted:leaf_drifted'
    }).id
    writeBoardConfigRow(database, drifted, true)
    insertBoardRow(database, drifted, { body_max_bytes: 1_048_576 })

    for (const runId of [truncated, drifted]) {
      const author = { dispatchId: 'ctx_author', terminalId: 'term_author' }
      expect(
        refusalOf(() => appendBoardPost(database, { runId, author, title: 't', body: 'b' }))
      ).toMatchObject({ code: 'start_grant_board_config_invalid', data: { runId } })
      expect(boardRowCounts(database, runId)).toEqual({ posts: 0, accesses: 0, revocations: 0 })
    }
  })

  it('reports inspection counters from the boards row', () => {
    const database = open()
    const runId = createBoardTestRun(database).runId
    appendBoardPost(database, {
      runId,
      author: addAuthor(database, runId),
      title: 'counting',
      body: '12345'
    })

    expect(boardCounts(database, runId)).toEqual({
      postCount: 1,
      bodyBytesTotal: 5,
      accessCount: 0,
      accessBytesTotal: 0,
      revision: 1,
      closedAt: null
    })
    expect(readBoardAdminState(database, runId)).toMatchObject({
      limits: { titleMaxBytes: 200, bodyMaxBytes: 32_768, maxPosts: 4_096, listMaxLimit: 200 }
    })
  })

  it('exports access pages as descriptors only, without manufacturing a new access row', () => {
    const database = open()
    const runId = createBoardTestRun(database).runId
    const reader = addAuthor(database, runId, 'ctx_reader')
    for (const index of [1, 2]) {
      appendBoardAccess(database, {
        ...listAccess(runId, reader),
        responseBytes: 64 * index
      })
    }
    const accessesBefore = readBoardRow(database, runId).access_count

    const page1 = boardExportPage(database, { runId, kind: 'accesses', limit: 1 })
    expect(page1.accesses).toHaveLength(1)
    expect(page1.posts).toEqual([])
    expect(page1.hasMore).toBe(true)
    expect(page1.accesses[0]).toMatchObject({
      readerDispatchId: reader.dispatchId,
      responseBytes: 64
    })

    const page2 = boardExportPage(database, {
      runId,
      kind: 'accesses',
      snapshotRef: page1.snapshot.ref,
      cursor: page1.nextCursor,
      limit: 1
    })
    expect(page2.accesses).toHaveLength(1)
    expect(page2.hasMore).toBe(false)
    expect(page2.accesses[0].responseBytes).toBe(128)
    expect(page2.snapshotCounts).toEqual({ posts: 0, accesses: 2, revocations: 0 })

    // Export is an observer read: it never records an access of its own.
    expect(readBoardRow(database, runId).access_count).toBe(accessesBefore)
  })

  it('runs the receipt recorder inside the write transaction and rolls back when it throws', () => {
    const database = open()
    const runId = createBoardTestRun(database).runId
    const author = addAuthor(database, runId)
    const observed: { inTransaction: boolean; revision: number }[] = []

    const appended = appendBoardPost(
      database,
      { runId, author, title: 'with receipt', body: 'b' },
      (receipt) => {
        observed.push({
          inTransaction: database.db.isTransaction,
          revision: receipt.kind === 'post' ? receipt.revision : -1
        })
        expect(receipt).toMatchObject({ kind: 'post', runId, postSeq: 1 })
      }
    )

    expect(observed).toEqual([{ inTransaction: true, revision: 1 }])
    expect(database.db.isTransaction).toBe(false)
    expect(readBoardPost(database, runId, appended.post.postId).title).toBe('with receipt')

    expect(() =>
      appendBoardPost(database, { runId, author, title: 'rolled back', body: 'b' }, () => {
        throw new Error('receipt store failed')
      })
    ).toThrow('receipt store failed')

    // The sequence allocation, the insert and the counters all belong to the same transaction.
    expect(readBoardRow(database, runId)).toMatchObject({
      next_post_seq: 1,
      post_count: 1,
      revision: 1
    })
    expect(boardRowCounts(database, runId).posts).toBe(1)
  })
})

/** A dispatch of this Run under an id the test appends with (§3.2 Dispatch-in-Run check). */
function addAuthor(db: OrchestrationDb, runId: string, dispatchId = 'ctx_author'): BoardAuthor {
  addBoardDispatch(db, runId, dispatchId)
  return { dispatchId, terminalId: `term_${dispatchId}` }
}

function listAccess(runId: string, reader: BoardAuthor): BoardAccessAppendInput {
  return {
    runId,
    reader,
    operation: 'list',
    query: { since: 0, limit: 50, tag: null, author: null },
    returnedIds: [],
    responseDescriptor: {
      schemaVersion: 1,
      kind: 'list',
      filters: { tag: null, author: null },
      since: 0,
      limit: 50,
      nextSince: 0,
      hasMore: false,
      highWater: 0
    },
    responseBytes: 0,
    receiptBytes: 0
  }
}
