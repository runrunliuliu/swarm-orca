import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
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
      store.run(tab, { kind: 'create', title: '登录 Auth migration', linkedIssues: ['#42'] })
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

it('keeps independent review hashes and refuses stale acknowledgements across tabs', async () => {
  const taskId = (await store.run('a', { kind: 'create', title: 'shared' })).current!.taskId
  await store.run('b', { kind: 'bind', taskId })
  const file = join(home, 'tasks', taskId, 'CONTEXT.md')
  await writeFile(file, 'one')
  const changed = await store.run('b', { kind: 'status' })
  expect(changed.conflict).toBe(true)
  const review = { kind: 'review', taskId, revision: changed.revision! } as const
  expect((await store.run('a', review)).conflict).toBe(false)
  expect((await store.run('b', { kind: 'status' })).conflict).toBe(true)
  await writeFile(file, 'two')
  await expect(store.run('a', { kind: 'archive', taskId })).rejects.toThrow('Review')
  await expect(store.run('b', review)).rejects.toThrow('changed again')
  expect(await readFile(file, 'utf8')).toBe('two')
  await store.run('a', {
    ...review,
    revision: (await store.run('a', { kind: 'status' })).revision!
  })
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

it('rejects path escapes and linked memory directories', async () => {
  await expect(store.run('../escape', { kind: 'snapshot' })).rejects.toThrow()
  await expect(store.run('a', { kind: 'bind', taskId: '../escape' })).rejects.toThrow()
  await symlink(home, join(home, 'tasks'), 'junction')
  await expect(store.run('a', { kind: 'create', title: 'unsafe' })).rejects.toThrow('directory')
})
