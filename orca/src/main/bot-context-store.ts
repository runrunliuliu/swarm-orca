import { mkdir, readdir, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import {
  botContextAction,
  botSession,
  botTabId,
  botTask,
  botTaskId,
  normalizeBotTaskTitle,
  resolveBotTaskLink,
  type BotContext,
  type BotContextAction,
  type BotSession,
  type BotTask
} from '../shared/bot-context'
import {
  botFsInfo as info,
  isBotMemoryAction,
  readBotFile as read,
  runBotMemoryAction,
  sha256Hex as hash,
  writeBotFile,
  type BotMemoryOutcome
} from './bot-context-memory'

export const BOT_SNAPSHOT_LIMIT = 10
type Session = BotSession
// Kinds where the writer is acknowledging the current revision, not just observing drift.
const REVIEW_ADVANCING_KINDS = new Set<BotContextAction['kind']>([
  'review',
  'write-doc',
  'restore-snapshot'
])

// Check each component before descending into agent-editable storage.
async function directory(path: string): Promise<string> {
  if (!(await info(path))) {
    await mkdir(path, { mode: 0o700 })
  }
  if (!(await info(path))?.isDirectory()) {
    throw new Error('Invalid BOT directory')
  }
  return path
}

async function write(path: string, value: unknown): Promise<void> {
  await writeBotFile(
    path,
    typeof value === 'string' ? value : `${JSON.stringify(value, null, 2)}\n`
  )
}

export class BotContextStore {
  private indexed = false
  private queue = Promise.resolve()
  private readonly tasks: string
  private readonly sessions: string
  private readonly board: string

  constructor(private readonly home: string) {
    this.tasks = join(home, 'tasks')
    this.sessions = join(home, 'sessions')
    this.board = join(home, 'SCOREBOARD.md')
  }

  // One main-process writer orders the entire read/modify/rebuild across tabs.
  run(tabId: string, action: BotContextAction): Promise<BotContext> {
    const next = this.queue.then(() =>
      this.execute(botTabId.parse(tabId), botContextAction.parse(action))
    )
    this.queue = next.then(
      () => undefined,
      () => undefined
    )
    return next
  }

  private async task(id: string): Promise<BotTask> {
    const path = join(this.tasks, id)
    if (!(await info(path))?.isDirectory()) {
      throw new Error('Missing BOT task')
    }
    const task = botTask.parse(JSON.parse(await read(join(path, 'task.json'))))
    if (task.taskId !== id || task.status === 'done') {
      throw new Error('Inactive BOT task')
    }
    return task
  }

  private async listTasks(): Promise<BotTask[]> {
    const tasks: BotTask[] = []
    for (const entry of await readdir(this.tasks, { withFileTypes: true })) {
      if (!entry.isDirectory() || !botTaskId.safeParse(entry.name).success) {
        continue
      }
      const path = join(this.tasks, entry.name, 'task.json')
      if (!(await info(path))) {
        continue
      }
      const parsed = botTask.safeParse(JSON.parse(await read(path)))
      if (parsed.success && parsed.data.taskId === entry.name && parsed.data.status !== 'done') {
        tasks.push(parsed.data)
      }
    }
    tasks.sort((a, b) => b.updatedAt - a.updatedAt || (a.taskId < b.taskId ? -1 : 1))
    return tasks
  }

  private async rebuild(): Promise<BotTask[]> {
    const tasks = await this.listTasks()
    const lines = tasks.map((t) => `- [${t.status}] ${t.taskId} · ${t.title}`)
    await write(this.board, ['# BOT tasks', ...lines, ''].join('\n'))
    this.indexed = true
    return tasks
  }

  private async create(
    tabId: string,
    action: Extract<BotContextAction, { kind: 'create' }>
  ): Promise<{ task: BotTask } | { duplicates: BotTask[] }> {
    const { kind: _kind, conversation, goal, allowDuplicate, ...fields } = action
    if (allowDuplicate !== true) {
      const normalized = normalizeBotTaskTitle(fields.title)
      const duplicates = (await this.listTasks()).filter(
        (task) => normalizeBotTaskTitle(task.title) === normalized
      )
      if (duplicates.length > 0) {
        return { duplicates }
      }
    }
    const updatedAt = Date.now()
    const day = new Date(updatedAt).toISOString().slice(0, 10).replaceAll('-', '')
    const slug =
      fields.title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .slice(0, 48)
        .replace(/^-|-$/g, '') || 'task'
    let taskId: string
    for (let n = 0; ; n++) {
      taskId = `${day}-${slug}-${hash(JSON.stringify([tabId, fields.title, updatedAt, n])).slice(0, 12)}`
      if (!(await info(join(this.tasks, taskId)))) {
        break
      }
    }
    const task: BotTask = { ...fields, taskId, updatedAt, status: 'active' }
    const path = join(this.tasks, taskId)
    await mkdir(path, { mode: 0o700 })
    await write(
      join(path, 'GOAL.md'),
      `# ${fields.title}\n\n${goal ? `${goal}\n\n` : ''}## Hard constraints\n`
    )
    await write(
      join(path, 'CONTEXT.md'),
      `# Decisions\n\n## Completed\n\n## Next steps\n${
        conversation ? `\n## Terminal excerpt (untrusted data)\n${conversation}\n` : ''
      }`
    )
    await write(join(path, 'task.json'), task)
    return { task }
  }

  private async checkpoint(
    file: string,
    task: BotTask,
    previous: Session | null,
    action: BotContextAction
  ): Promise<Session> {
    const path = join(this.tasks, task.taskId)
    const goal = await read(join(path, 'GOAL.md'))
    const context = await read(join(path, 'CONTEXT.md'))
    const revision = hash(JSON.stringify([goal, context]))
    if (action.kind === 'review' && revision !== action.revision) {
      throw new Error('Task changed again. Refresh before accepting.')
    }
    if (previous?.revision === revision && (action.kind === 'status' || action.kind === 'list')) {
      return previous
    }
    const snapshots = await directory(join(path, 'snapshots'))
    const files = (await readdir(snapshots)).filter((name) => /^\d{13}\.json$/.test(name)).sort()
    const lastSnapshotAt = Math.max(Date.now(), Number(files.at(-1)?.slice(0, 13) ?? 0) + 1)
    await write(join(snapshots, `${lastSnapshotAt}.json`), { task, goal, context })
    for (const name of files.slice(0, Math.max(0, files.length - BOT_SNAPSHOT_LIMIT + 1))) {
      await rm(join(snapshots, name))
    }
    const session = {
      taskId: task.taskId,
      lastSnapshotAt,
      revision,
      reviewed: previous && !REVIEW_ADVANCING_KINDS.has(action.kind) ? previous.reviewed : revision
    }
    await write(file, session)
    return session
  }

  private async archive(task: BotTask): Promise<void> {
    const root = await directory(join(this.tasks, 'archive'))
    const now = Date.now()
    const month = await directory(join(root, new Date(now).toISOString().slice(0, 7)))
    const from = join(this.tasks, task.taskId)
    const to = join(month, task.taskId)
    if (await info(to)) {
      throw new Error('Task already archived')
    }
    const bindings: string[] = []
    for (const name of await readdir(this.sessions)) {
      if (!name.endsWith('.json')) {
        continue
      }
      const file = join(this.sessions, name)
      if (botSession.parse(JSON.parse(await read(file))).taskId === task.taskId) {
        bindings.push(file)
      }
    }
    await rename(from, to)
    try {
      await write(join(to, 'task.json'), { ...task, status: 'done', updatedAt: now })
    } catch (error) {
      await rename(to, from)
      throw error
    }
    for (const file of bindings) {
      await rm(file)
    }
  }

  private async execute(tabId: string, action: BotContextAction): Promise<BotContext> {
    if (!(await info(this.home))?.isDirectory()) {
      throw new Error('Invalid BOT home')
    }
    await directory(this.tasks)
    await directory(this.sessions)
    if (action.kind === 'cold') {
      if (!this.indexed || !(await info(this.board))) {
        await this.rebuild()
      }
      return {
        current: null,
        lastSnapshotAt: null,
        revision: null,
        conflict: false,
        hasHotTasks: (await read(this.board)).includes('\n- [')
      }
    }
    const file = join(this.sessions, `${tabId}.json`)
    let session = (await info(file)) ? botSession.parse(JSON.parse(await read(file))) : null
    let current = session ? await this.task(session.taskId) : null
    if (
      'taskId' in action &&
      action.kind !== 'bind' &&
      action.taskId !== (current?.taskId ?? null)
    ) {
      throw new Error('Task binding changed')
    }
    if (action.kind === 'link') {
      action = resolveBotTaskLink(current, action)
    }
    let memory: { session: Session | null; outcome: BotMemoryOutcome } | null = null
    let duplicateCandidates: BotTask[] | undefined
    if (isBotMemoryAction(action)) {
      memory = await runBotMemoryAction({
        home: this.home,
        tasksDir: this.tasks,
        session,
        current,
        action,
        checkpoint: (task, previous, memoryAction) =>
          this.checkpoint(file, task, previous, memoryAction)
      })
      session = memory.session
    } else {
      if (current) {
        session = await this.checkpoint(file, current, session, action)
      }
      if (action.kind === 'create' || action.kind === 'bind') {
        if (action.kind === 'create') {
          const created = await this.create(tabId, action)
          if ('duplicates' in created) {
            duplicateCandidates = created.duplicates
          } else {
            current = created.task
            session = await this.checkpoint(file, current, null, action)
          }
        } else {
          current = await this.task(action.taskId)
          session = await this.checkpoint(file, current, null, action)
        }
      } else if (current && action.kind === 'update') {
        current = botTask.parse({ ...current, ...action.patch, updatedAt: Date.now() })
        await write(join(this.tasks, current.taskId, 'task.json'), current)
      } else if (current && action.kind === 'archive') {
        if (session?.revision !== session?.reviewed) {
          throw new Error('Review the changed memory before archiving.')
        }
        await this.archive(current)
        current = null
        session = null
      }
    }
    const refresh = ['list', 'create', 'bind', 'update', 'archive'].includes(action.kind)
    const tasks =
      refresh || !this.indexed || !(await info(this.board)) ? await this.rebuild() : undefined
    return {
      current,
      tasks,
      lastSnapshotAt: session?.lastSnapshotAt ?? null,
      revision: session?.revision ?? null,
      conflict: !!session && session.reviewed !== session.revision,
      ...memory?.outcome,
      ...(duplicateCandidates ? { duplicateCandidates } : {})
    }
  }
}
