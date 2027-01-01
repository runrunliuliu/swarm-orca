import { link, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { BOT_SNAPSHOT_LIMIT, BotContextStore } from './bot-context-store'

let home: string
let store: BotContextStore
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'bot-memory-'))
  store = new BotContextStore(home)
})
afterEach(async () => {
  vi.restoreAllMocks()
  await rm(home, { recursive: true, force: true })
})

it('keeps casual tabs unbound and rebuilds only hot tasks deterministically across racing tabs', async () => {
  expect((await store.run('a', { kind: 'cold' })).hasHotTasks).toBe(false)
  expect(await readdir(join(home, 'tasks'))).toEqual([])
  expect(await readdir(join(home, 'sessions'))).toEqual([])
  vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 11, 25))
  const [a, b] = await Promise.all(
    ['a', 'b'].map((tab) =>
      store.run(tab, {
        kind: 'create',
        title: '登录 Auth migration',
        linkedIssues: ['#42'],
        allowDuplicate: true
      })
    )
  )
  const taskId = a.current!.taskId
  expect(taskId).toMatch(/^20261225-auth-migration-[0-9a-f]+$/)
  expect(b.current!.taskId).not.toBe(taskId)
  const renamed = await store.run('a', {
    kind: 'update',
    taskId,
    patch: { title: 'New name', status: 'paused' }
  })
  expect(renamed.current).toMatchObject({ taskId, linkedIssues: ['#42'] })
  const board = join(home, 'SCOREBOARD.md')
  const text = await readFile(board, 'utf8')
  expect(text).toContain(`[paused] ${taskId} · New name`)
  expect(text).toContain(`[active] ${b.current!.taskId}`)
  await writeFile(board, 'stale')
  expect((await new BotContextStore(home).run('c', { kind: 'cold' })).hasHotTasks).toBe(true)
  expect(await readFile(board, 'utf8')).toBe(text)
})

it('keeps the goal separate and snapshots only the latest revisions, recoverable on a fresh store', async () => {
  const created = await store.run('a', { kind: 'create', title: 'Migrate auth' })
  const path = join(home, 'tasks', created.current!.taskId)
  const goal = await readFile(join(path, 'GOAL.md'), 'utf8')
  for (let i = 1; i <= BOT_SNAPSHOT_LIMIT + 2; i++) {
    await writeFile(
      join(path, 'CONTEXT.md'),
      `Decision: OIDC. Completed step ${i}. Next: rotate keys.`
    )
    await store.run('a', { kind: 'status' })
  }
  const files = (await readdir(join(path, 'snapshots'))).sort()
  expect(files).toHaveLength(BOT_SNAPSHOT_LIMIT)
  const latest = JSON.parse(await readFile(join(path, 'snapshots', files.at(-1)!), 'utf8'))
  const restored = await new BotContextStore(home).run('a', { kind: 'status' })
  expect(restored.current?.taskId).toBe(created.current?.taskId)
  expect(latest.goal).toBe(goal)
  expect(latest.context).toBe(
    `Decision: OIDC. Completed step ${BOT_SNAPSHOT_LIMIT + 2}. Next: rotate keys.`
  )
  expect(await readFile(join(path, 'GOAL.md'), 'utf8')).toBe(goal)
})

it('realigns reviewed on disk drift and archives without a review gate', async () => {
  const taskId = (await store.run('a', { kind: 'create', title: 'shared' })).current!.taskId
  await store.run('b', { kind: 'bind', taskId })
  const file = join(home, 'tasks', taskId, 'CONTEXT.md')
  const snapshotsDir = join(home, 'tasks', taskId, 'snapshots')

  await writeFile(file, 'one')
  const changed = await store.run('b', { kind: 'status' })
  expect(changed.conflict).toBe(false)
  expect((await store.run('a', { kind: 'status' })).conflict).toBe(false)

  await writeFile(file, 'two')
  // A review acknowledgement still refuses a stale revision.
  const review = { kind: 'review', taskId, revision: changed.revision! } as const
  await expect(store.run('a', review)).rejects.toThrow('changed again')
  await store.run('a', {
    ...review,
    revision: (await store.run('a', { kind: 'status' })).revision!
  })

  // A session file left drifted by an older build realigns on the next poll
  // without minting another snapshot.
  const sessionFile = join(home, 'sessions', 'a.json')
  const drifted = JSON.parse(await readFile(sessionFile, 'utf8'))
  await writeFile(sessionFile, JSON.stringify({ ...drifted, reviewed: 'stale' }))
  const snapshotCount = (await readdir(snapshotsDir)).length
  const polled = await store.run('a', { kind: 'status' })
  expect(polled.conflict).toBe(false)
  expect((await readdir(snapshotsDir)).length).toBe(snapshotCount)

  await store.run('a', { kind: 'archive', taskId })
  expect((await store.run('b', { kind: 'status' })).current).toBeNull()
  const [month] = await readdir(join(home, 'tasks', 'archive'))
  expect(month).toMatch(/^\d{4}-\d{2}$/)
  expect(
    JSON.parse(await readFile(join(home, 'tasks', 'archive', month, taskId, 'task.json'), 'utf8'))
      .status
  ).toBe('done')
})

it('writes an optional goal into GOAL.md without adding it to the task record', async () => {
  const created = await store.run('a', {
    kind: 'create',
    title: 'Docs refresh',
    goal: 'Rewrite the billing guide.'
  })
  const path = join(home, 'tasks', created.current!.taskId)
  expect(await readFile(join(path, 'GOAL.md'), 'utf8')).toContain('Rewrite the billing guide.')
  expect(created.current).not.toHaveProperty('goal')
})

it('reads and writes memory docs under revision CAS without silent overwrites', async () => {
  const created = await store.run('a', { kind: 'create', title: 'Doc task' })
  const taskId = created.current!.taskId
  const goalPath = join(home, 'tasks', taskId, 'GOAL.md')

  const read = await store.run('a', { kind: 'read-doc', docKind: 'goal' })
  expect(read.doc?.content).toContain('# Doc task')
  expect(read.doc?.revision).toMatch(/^[a-f0-9]{64}$/)
  expect(read.doc?.updatedAt).not.toBeNull()

  const stale = await store.run('a', {
    kind: 'write-doc',
    docKind: 'goal',
    content: 'stale write',
    expectedRevision: '0'.repeat(64)
  })
  expect(stale.docConflict?.content).toContain('# Doc task')
  expect(stale.docConflict?.revision).toBe(read.doc!.revision)
  expect(await readFile(goalPath, 'utf8')).toContain('# Doc task')

  const written = await store.run('a', {
    kind: 'write-doc',
    docKind: 'goal',
    content: '# Doc task\n\nedited goal',
    expectedRevision: read.doc!.revision
  })
  expect(written.doc?.content).toBe('# Doc task\n\nedited goal')
  expect(written.conflict).toBe(false)
  expect(await readFile(goalPath, 'utf8')).toBe('# Doc task\n\nedited goal')

  await expect(store.run('b', { kind: 'read-doc', docKind: 'goal' })).rejects.toThrow(
    'No bound BOT task'
  )
  const profile = await store.run('b', { kind: 'read-doc', docKind: 'profile' })
  expect(profile.doc).toMatchObject({ docKind: 'profile', content: '', updatedAt: null })
  const profileWrite = await store.run('b', {
    kind: 'write-doc',
    docKind: 'profile',
    content: '# edited profile',
    expectedRevision: profile.doc!.revision
  })
  expect(profileWrite.doc?.content).toBe('# edited profile')
  expect(await readFile(join(home, 'PROFILE.md'), 'utf8')).toBe('# edited profile')
})

it('lists snapshots newest-first, reads one fully and restores with a pre-restore snapshot', async () => {
  const created = await store.run('a', { kind: 'create', title: 'Snapshot task' })
  const taskId = created.current!.taskId
  const dir = join(home, 'tasks', taskId)
  const contextPath = join(dir, 'CONTEXT.md')
  const snapshotsDir = join(dir, 'snapshots')

  await writeFile(contextPath, 'state one')
  await store.run('a', { kind: 'status' })
  await writeFile(contextPath, 'state two')
  await store.run('a', { kind: 'status' })

  const listed = await store.run('a', { kind: 'list-snapshots' })
  const entries = listed.snapshots!
  expect(entries.length).toBeGreaterThanOrEqual(2)
  const ids = entries.map((entry) => entry.snapshotId)
  expect([...ids].sort().toReversed()).toEqual(ids)
  expect(entries[0]!.bytes).toBeGreaterThan(0)
  expect(entries[0]!.taskTitle).toBe('Snapshot task')

  const full = await store.run('a', {
    kind: 'list-snapshots',
    snapshotId: entries[0]!.snapshotId
  })
  expect(full.snapshot?.context).toBe('state two')
  expect(full.snapshot?.goal).toContain('# Snapshot task')
  await expect(
    store.run('a', { kind: 'list-snapshots', snapshotId: '9999999999999' })
  ).rejects.toThrow('Missing BOT snapshot')

  const before = (await readdir(snapshotsDir)).length
  const restored = await store.run('a', {
    kind: 'restore-snapshot',
    snapshotId: entries[1]!.snapshotId
  })
  expect(restored.conflict).toBe(false)
  expect(await readFile(contextPath, 'utf8')).toBe('state one')
  const after = await readdir(snapshotsDir)
  expect(after.length).toBe(before + 2)
  const contents = await Promise.all(
    after.map((name) => readFile(join(snapshotsDir, name), 'utf8'))
  )
  expect(contents.some((content) => content.includes('state two'))).toBe(true)
})

it('returns duplicate candidates for same-name active tasks unless allowDuplicate', async () => {
  const first = await store.run('a', { kind: 'create', title: 'Fix Login!!! ' })
  const dup = await store.run('b', { kind: 'create', title: 'fix   login' })
  expect(dup.current).toBeNull()
  expect(dup.duplicateCandidates?.map((task) => task.taskId)).toEqual([first.current!.taskId])
  expect(await readdir(join(home, 'tasks'))).toHaveLength(1)

  const forced = await store.run('b', {
    kind: 'create',
    title: 'fix login',
    allowDuplicate: true
  })
  expect(forced.current?.taskId).not.toBe(first.current!.taskId)
  expect(forced.duplicateCandidates).toBeUndefined()
  expect(await readdir(join(home, 'tasks'))).toHaveLength(2)

  await store.run('a', {
    kind: 'update',
    taskId: first.current!.taskId,
    patch: { status: 'paused' }
  })
  const stillDup = await store.run('c', { kind: 'create', title: 'FIX LOGIN' })
  expect(stillDup.duplicateCandidates).toHaveLength(2)
})

it('rejects unsafe or oversized memory doc files', async () => {
  const created = await store.run('a', { kind: 'create', title: 'Safe docs' })
  const goalPath = join(home, 'tasks', created.current!.taskId, 'GOAL.md')
  const outside = join(home, 'outside.md')
  await writeFile(outside, 'secret')

  await rm(goalPath)
  await symlink(outside, goalPath)
  await expect(store.run('a', { kind: 'read-doc', docKind: 'goal' })).rejects.toThrow(
    'Invalid or oversized'
  )
  await rm(goalPath)
  await link(outside, goalPath)
  await expect(store.run('a', { kind: 'read-doc', docKind: 'goal' })).rejects.toThrow(
    'Invalid or oversized'
  )
  await rm(goalPath)
  await writeFile(goalPath, 'x'.repeat(4 * 1024 * 1024 + 1))
  await expect(store.run('a', { kind: 'read-doc', docKind: 'goal' })).rejects.toThrow(
    'Invalid or oversized'
  )

  const profile = await store.run('b', { kind: 'read-doc', docKind: 'profile' })
  await expect(
    store.run('b', {
      kind: 'write-doc',
      docKind: 'profile',
      content: '€'.repeat(1_400_000),
      expectedRevision: profile.doc!.revision
    })
  ).rejects.toThrow('4 MiB')
})

it('rejects a linked snapshots directory', async () => {
  const created = await store.run('a', { kind: 'create', title: 'Linked snaps' })
  const snapshotsDir = join(home, 'tasks', created.current!.taskId, 'snapshots')
  const outside = join(home, 'elsewhere')
  await mkdir(outside)
  await rm(snapshotsDir, { recursive: true })
  await symlink(outside, snapshotsDir)
  await expect(store.run('a', { kind: 'list-snapshots' })).rejects.toThrow('Invalid BOT directory')
  await expect(
    store.run('a', { kind: 'restore-snapshot', snapshotId: '1'.repeat(13) })
  ).rejects.toThrow('Invalid BOT directory')
})

it('rejects path escapes and linked memory directories', async () => {
  await expect(store.run('../escape', { kind: 'snapshot' })).rejects.toThrow()
  await expect(store.run('a', { kind: 'bind', taskId: '../escape' })).rejects.toThrow()
  await symlink(home, join(home, 'tasks'), 'junction')
  await expect(store.run('a', { kind: 'create', title: 'unsafe' })).rejects.toThrow('directory')
})

it('creates a linked task and serializes concurrent link changes against its binding', async () => {
  const { current } = await store.run('bot', {
    kind: 'link',
    taskId: null,
    title: 'Login',
    repo: 'r',
    worktree: 'r::/fix',
    issue: '#42'
  })
  const taskId = current!.taskId
  const action = { kind: 'link', taskId } as const
  await Promise.all(['#43', '#44', '#43'].map((issue) => store.run('bot', { ...action, issue })))
  await store.run('bot', { ...action, issue: '#42', remove: true })
  expect(
    JSON.parse(await readFile(join(home, 'tasks', taskId, 'task.json'), 'utf8'))
  ).toMatchObject({
    linkedRepos: ['r'],
    linkedWorktrees: ['r::/fix'],
    linkedIssues: ['#43', '#44']
  })
  await expect(store.run('bot', { ...action, taskId: null, issue: '#45' })).rejects.toThrow(
    'binding changed'
  )
})
