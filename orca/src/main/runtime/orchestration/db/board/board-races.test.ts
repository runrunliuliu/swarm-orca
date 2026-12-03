import { rmSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type Database from '../../../../sqlite/sync-database'
import type { OrchestrationDb } from '../orchestration-db'
import {
  appendBoardAccess,
  appendBoardPost,
  boardExportPage,
  revokeBoardMember
} from './board-store'
import {
  addBoardDispatch,
  boardRowCounts,
  createBoardTestRun,
  openFileBoardDatabase,
  readBoardRow,
  refusalOf,
  type BoardTestDatabase
} from './board-test-fixture'

const author = { dispatchId: 'ctx_worker', terminalId: 'term_worker' }
const handles: BoardTestDatabase[] = []

afterEach(() => {
  vi.restoreAllMocks()
  const closed = handles.splice(0)
  for (const handle of closed) {
    handle.db.close()
  }
  for (const dir of new Set(closed.map((handle) => handle.dir))) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Board store concurrency', () => {
  it('allocates contiguous unique sequences across two connections and keeps exact counters', () => {
    const first = openConnection()
    const runId = createBoardTestRun(first.db).runId
    addBoardDispatch(first.db, runId, author.dispatchId)
    const second = openConnection({ path: first.path, dir: first.dir })

    // Ten appends is the per-Dispatch window limit (§5.6), so the stop here is the bound, not the race.
    const seqs: number[] = []
    for (let index = 0; index < 10; index += 1) {
      const database = index % 2 === 0 ? first.db : second.db
      seqs.push(
        appendBoardPost(database, {
          runId,
          author,
          title: `interleaved ${index}`,
          body: '0123456789'
        }).post.seq
      )
    }

    expect(seqs).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
    expect(new Set(seqs).size).toBe(10)
    expect(readBoardRow(first.db, runId)).toMatchObject({
      next_post_seq: 10,
      post_count: 10,
      body_bytes_total: 100,
      revision: 10
    })
    // The second connection reads the same committed counters, not its own cache.
    expect(readBoardRow(second.db, runId)).toMatchObject({ post_count: 10, next_post_seq: 10 })
  })

  it('serializes two writers: the second commits before the first takes the lock, so seq stays contiguous', () => {
    const first = openConnection()
    const runId = createBoardTestRun(first.db).runId
    addBoardDispatch(first.db, runId, author.dispatchId)
    const second = openConnection({ path: first.path, dir: first.dir })
    const sqlite = sqliteFor(first.db)
    const exec = sqlite.exec.bind(sqlite)
    let interleaved = false
    let secondSeq = 0

    vi.spyOn(sqlite, 'exec').mockImplementation((sql) => {
      if (!interleaved && sql === 'BEGIN IMMEDIATE') {
        interleaved = true
        secondSeq = appendBoardPost(second.db, {
          runId,
          author,
          title: 'other connection wins the lock first',
          body: 'b'
        }).post.seq
      }
      return exec(sql)
    })

    const firstAppend = appendBoardPost(first.db, {
      runId,
      author,
      title: 'first connection',
      body: 'b'
    })

    expect(interleaved).toBe(true)
    expect([secondSeq, firstAppend.post.seq]).toEqual([1, 2])
    expect(readBoardRow(first.db, runId)).toMatchObject({ post_count: 2, next_post_seq: 2 })
  })

  it('refuses a second writer while the first holds the write lock, leaving no rows behind', () => {
    const first = openConnection()
    const runId = createBoardTestRun(first.db).runId
    addBoardDispatch(first.db, runId, author.dispatchId)
    const second = openConnection({ path: first.path, dir: first.dir })
    sqliteFor(second.db).pragma('busy_timeout = 0')
    const sqlite = sqliteFor(first.db)
    const exec = sqlite.exec.bind(sqlite)
    let blocked = false

    vi.spyOn(sqlite, 'exec').mockImplementation((sql) => {
      const result = exec(sql)
      if (!blocked && sql === 'BEGIN IMMEDIATE') {
        blocked = true
        expect(() =>
          appendBoardPost(second.db, { runId, author, title: 'loser', body: 'b' })
        ).toThrow(/database is locked/)
      }
      return result
    })

    const appended = appendBoardPost(first.db, { runId, author, title: 'winner', body: 'b' })

    expect(blocked).toBe(true)
    expect(appended.post.seq).toBe(1)
    expect(boardRowCounts(first.db, runId).posts).toBe(1)
    expect(readBoardRow(first.db, runId)).toMatchObject({ post_count: 1, next_post_seq: 1 })
  })

  it('excludes a post committed after the snapshot from that snapshot pages, and refuses a stale ref', () => {
    const first = openConnection()
    const runId = createBoardTestRun(first.db).runId
    addBoardDispatch(first.db, runId, author.dispatchId)
    appendBoardPost(first.db, { runId, author, title: 'inside the snapshot', body: 'b' })
    const second = openConnection({ path: first.path, dir: first.dir })

    const page1 = boardExportPage(first.db, { runId, kind: 'posts', limit: 10 })
    expect(page1.posts.map((post) => post.seq)).toEqual([1])
    expect(page1.snapshot.postHighWater).toBe(1)
    expect(page1.snapshotCounts).toEqual({ posts: 1, accesses: 0, revocations: 0 })

    appendBoardPost(second.db, { runId, author, title: 'after the snapshot', body: 'b' })

    const page2 = boardExportPage(first.db, {
      runId,
      kind: 'posts',
      snapshotRef: page1.snapshot.ref,
      cursor: page1.nextCursor,
      limit: 10
    })
    expect(page2.posts).toEqual([])
    expect(page2.hasMore).toBe(false)
    // The snapshot's own view is still two rows old <= high-water 1; the live counters moved on.
    expect(page2.snapshotCounts).toEqual({ posts: 1, accesses: 0, revocations: 0 })
    expect(page2.counts.postCount).toBe(2)

    const fresh = boardExportPage(first.db, { runId, kind: 'posts', limit: 10 })
    expect(fresh.posts.map((post) => post.seq)).toEqual([1, 2])

    expect(
      refusalOf(() =>
        boardExportPage(first.db, {
          runId,
          kind: 'posts',
          snapshotRef: `${page1.snapshot.ref.slice(0, -4)}AAAA`
        })
      )
    ).toMatchObject({ code: 'board_snapshot_stale' })
  })

  it('refuses a snapshot whose filters or database generation changed', () => {
    const first = openConnection()
    const runId = createBoardTestRun(first.db).runId
    addBoardDispatch(first.db, runId, author.dispatchId)
    appendBoardPost(first.db, { runId, author, title: 'one', body: 'b' })
    const page1 = boardExportPage(first.db, { runId, kind: 'posts' })

    // Changing a filter binds to a different traversal, so the old reference cannot be reinterpreted.
    expect(
      refusalOf(() =>
        boardExportPage(first.db, {
          runId,
          kind: 'posts',
          snapshotRef: page1.snapshot.ref,
          filters: { tag: 'parser' }
        })
      )
    ).toMatchObject({ code: 'board_snapshot_stale' })

    // Data writes do not move the generation (a snapshot must survive concurrent appends) ...
    appendBoardPost(first.db, { runId, author, title: 'two', body: 'b' })
    expect(
      boardExportPage(first.db, {
        runId,
        kind: 'posts',
        snapshotRef: page1.snapshot.ref,
        cursor: page1.nextCursor
      })
    ).toMatchObject({ posts: [], hasMore: false })

    // ... a schema change does: paging a snapshot across a migration is not meaningful.
    first.db.db.exec('CREATE TABLE board_schema_bump (id INTEGER PRIMARY KEY)')
    expect(
      refusalOf(() =>
        boardExportPage(first.db, {
          runId,
          kind: 'posts',
          snapshotRef: page1.snapshot.ref,
          cursor: page1.nextCursor
        })
      )
    ).toMatchObject({ code: 'board_snapshot_stale' })
  })

  it('fences a revoked member inside stop grace: the revocation row alone refuses a concurrent post/list/read', () => {
    // Boundary this test records: a request whose admission transaction started (and passed its
    // checks) before the revocation commit still returns its response — committed responses are not
    // retractable (§5.2). The fence is that no admission *transaction* that begins after the commit
    // can pass, while the Dispatch is still `dispatched`, i.e. still inside stop grace.
    const first = openConnection()
    const runId = createBoardTestRun(first.db).runId
    addBoardDispatch(first.db, runId, author.dispatchId)
    const second = openConnection({ path: first.path, dir: first.dir })
    const sqlite = sqliteFor(first.db)
    const exec = sqlite.exec.bind(sqlite)
    let revoked = false

    vi.spyOn(sqlite, 'exec').mockImplementation((sql) => {
      if (!revoked && sql === 'BEGIN IMMEDIATE') {
        revoked = true
        revokeBoardMember(second.db, {
          runId,
          dispatchId: author.dispatchId,
          authority: { role: 'run_owner', terminalHandle: 'term_coordinator' },
          reason: 'roster cut at the stop grace boundary'
        })
      }
      return exec(sql)
    })

    expect(
      refusalOf(() => appendBoardPost(first.db, { runId, author, title: 'raced', body: 'b' }))
    ).toMatchObject({
      code: 'board_member_revoked',
      data: { runId, dispatchId: author.dispatchId }
    })
    expect(revoked).toBe(true)
    expect(boardRowCounts(first.db, runId)).toMatchObject({ posts: 0, revocations: 1 })

    // The list/read admission is the same fence: the audit access row is refused too.
    expect(
      refusalOf(() =>
        appendBoardAccess(first.db, {
          runId,
          reader: author,
          operation: 'read',
          query: { postId: 'bpost_any' },
          returnedIds: ['bpost_any'],
          responseDescriptor: { schemaVersion: 1, kind: 'read', postId: 'bpost_any' },
          responseBytes: 1,
          receiptBytes: 0
        })
      )
    ).toMatchObject({ code: 'board_member_revoked' })
    expect(boardRowCounts(first.db, runId)).toMatchObject({ posts: 0, accesses: 0 })
  })
})

function openConnection(options: { path?: string; dir?: string } = {}): BoardTestDatabase {
  const handle = openFileBoardDatabase(options)
  handles.push(handle)
  return handle
}

function sqliteFor(db: OrchestrationDb): Database.Database {
  return (db as unknown as { db: Database.Database }).db
}
