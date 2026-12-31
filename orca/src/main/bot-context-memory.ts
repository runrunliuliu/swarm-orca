import { createHash } from 'node:crypto'
import { lstat, readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import {
  botTask,
  type BotContextAction,
  type BotDocKind,
  type BotMemoryDoc,
  type BotSession,
  type BotSnapshotContent,
  type BotSnapshotEntry,
  type BotTask
} from '../shared/bot-context'
import { writePluginFileAtomically } from './plugins/plugin-atomic-file-write'

export const BOT_DOC_SIZE_LIMIT = 4 * 1024 * 1024

const snapshotFileSchema = z.object({
  task: botTask,
  goal: z.string().max(BOT_DOC_SIZE_LIMIT),
  context: z.string().max(BOT_DOC_SIZE_LIMIT)
})

export type BotMemoryAction = Extract<
  BotContextAction,
  { kind: 'read-doc' | 'write-doc' | 'list-snapshots' | 'restore-snapshot' }
>
export type BotMemoryOutcome = {
  doc?: BotMemoryDoc
  docConflict?: BotMemoryDoc
  snapshots?: BotSnapshotEntry[]
  snapshot?: BotSnapshotContent
}
export type BotMemoryCheckpoint = (
  task: BotTask,
  session: BotSession | null,
  action: BotContextAction
) => Promise<BotSession>

const BOT_MEMORY_KINDS = new Set<BotContextAction['kind']>([
  'read-doc',
  'write-doc',
  'list-snapshots',
  'restore-snapshot'
])

export function isBotMemoryAction(action: BotContextAction): action is BotMemoryAction {
  return BOT_MEMORY_KINDS.has(action.kind)
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

export async function botFsInfo(path: string) {
  try {
    return await lstat(path)
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return null
    }
    throw error
  }
}

export async function readBotFile(path: string): Promise<string> {
  const stat = await botFsInfo(path)
  if (!stat?.isFile() || stat.nlink !== 1 || stat.size > BOT_DOC_SIZE_LIMIT) {
    throw new Error('Invalid or oversized BOT memory file')
  }
  return readFile(path, 'utf8')
}

export async function writeBotFile(path: string, content: string): Promise<void> {
  await writePluginFileAtomically(path, content, { mode: 0o600 })
}

function docPath(
  home: string,
  tasksDir: string,
  docKind: BotDocKind,
  task: BotTask | null
): string {
  if (docKind === 'profile') {
    return join(home, 'PROFILE.md')
  }
  if (!task) {
    throw new Error('No bound BOT task')
  }
  return join(tasksDir, task.taskId, docKind === 'goal' ? 'GOAL.md' : 'CONTEXT.md')
}

async function readDoc(path: string, docKind: BotDocKind): Promise<BotMemoryDoc> {
  const stat = await botFsInfo(path)
  if (!stat) {
    return { docKind, content: '', revision: sha256Hex(''), updatedAt: null }
  }
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > BOT_DOC_SIZE_LIMIT) {
    throw new Error('Invalid or oversized BOT memory file')
  }
  const content = await readFile(path, 'utf8')
  return { docKind, content, revision: sha256Hex(content), updatedAt: stat.mtimeMs }
}

async function listSnapshots(
  tasksDir: string,
  task: BotTask,
  snapshotId: string | undefined
): Promise<BotMemoryOutcome> {
  const dir = join(tasksDir, task.taskId, 'snapshots')
  const dirStat = await botFsInfo(dir)
  if (dirStat && !dirStat.isDirectory()) {
    throw new Error('Invalid BOT directory')
  }
  const names = dirStat?.isDirectory()
    ? (await readdir(dir))
        .filter((name) => /^\d{13}\.json$/.test(name))
        .sort()
        .toReversed()
    : []
  if (snapshotId !== undefined) {
    const path = join(dir, `${snapshotId}.json`)
    if (!(await botFsInfo(path))?.isFile()) {
      throw new Error('Missing BOT snapshot')
    }
    const parsed = snapshotFileSchema.parse(JSON.parse(await readBotFile(path)))
    return { snapshot: { snapshotId, goal: parsed.goal, context: parsed.context } }
  }
  const snapshots: BotSnapshotEntry[] = []
  for (const name of names) {
    const stat = await botFsInfo(join(dir, name))
    if (!stat?.isFile()) {
      continue
    }
    let taskTitle: string | null = null
    let taskUpdatedAt: number | null = null
    try {
      const parsed = snapshotFileSchema.safeParse(JSON.parse(await readBotFile(join(dir, name))))
      if (parsed.success) {
        taskTitle = parsed.data.task.title
        taskUpdatedAt = parsed.data.task.updatedAt
      }
    } catch {
      // An unreadable snapshot still lists by name and size.
    }
    snapshots.push({
      snapshotId: name.slice(0, 13),
      createdAt: Number(name.slice(0, 13)),
      bytes: stat.size,
      taskTitle,
      taskUpdatedAt
    })
  }
  return { snapshots }
}

async function restoreSnapshot(
  tasksDir: string,
  task: BotTask,
  snapshotId: string,
  session: BotSession | null,
  checkpoint: BotMemoryCheckpoint
): Promise<{ session: BotSession | null; outcome: BotMemoryOutcome }> {
  const dir = join(tasksDir, task.taskId, 'snapshots')
  const dirStat = await botFsInfo(dir)
  if (dirStat && !dirStat.isDirectory()) {
    throw new Error('Invalid BOT directory')
  }
  const path = join(dir, `${snapshotId}.json`)
  if (!(await botFsInfo(path))?.isFile()) {
    throw new Error('Missing BOT snapshot')
  }
  const snapshot = snapshotFileSchema.parse(JSON.parse(await readBotFile(path)))
  const taskDir = join(tasksDir, task.taskId)
  session = await checkpoint(task, session, { kind: 'snapshot' })
  await writeBotFile(join(taskDir, 'GOAL.md'), snapshot.goal)
  await writeBotFile(join(taskDir, 'CONTEXT.md'), snapshot.context)
  session = await checkpoint(task, session, { kind: 'restore-snapshot', snapshotId })
  return { session, outcome: {} }
}

// Doc reads/writes and snapshot history for the bound task (or global PROFILE.md),
// serialized by the caller's checkpoint queue.
export async function runBotMemoryAction(args: {
  home: string
  tasksDir: string
  session: BotSession | null
  current: BotTask | null
  action: BotMemoryAction
  checkpoint: BotMemoryCheckpoint
}): Promise<{ session: BotSession | null; outcome: BotMemoryOutcome }> {
  const { home, tasksDir, current, action, checkpoint } = args
  let { session } = args
  if (current && (action.kind === 'read-doc' || action.kind === 'list-snapshots')) {
    session = await checkpoint(current, session, { kind: 'status' })
  }
  if (action.kind === 'read-doc') {
    const task = action.docKind === 'profile' ? null : current
    const doc = await readDoc(docPath(home, tasksDir, action.docKind, task), action.docKind)
    return { session, outcome: { doc } }
  }
  if (action.kind === 'write-doc') {
    const task = action.docKind === 'profile' ? null : current
    const path = docPath(home, tasksDir, action.docKind, task)
    const disk = await readDoc(path, action.docKind)
    if (disk.revision !== action.expectedRevision) {
      return { session, outcome: { docConflict: disk } }
    }
    if (Buffer.byteLength(action.content, 'utf8') > BOT_DOC_SIZE_LIMIT) {
      throw new Error('BOT memory document exceeds 4 MiB')
    }
    if (task) {
      session = await checkpoint(task, session, { kind: 'status' })
    }
    await writeBotFile(path, action.content)
    const doc = await readDoc(path, action.docKind)
    if (task) {
      session = await checkpoint(task, session, action)
    }
    return { session, outcome: { doc } }
  }
  if (action.kind === 'list-snapshots') {
    if (!current) {
      throw new Error('No bound BOT task')
    }
    return { session, outcome: await listSnapshots(tasksDir, current, action.snapshotId) }
  }
  if (!current) {
    throw new Error('No bound BOT task')
  }
  return restoreSnapshot(tasksDir, current, action.snapshotId, session, checkpoint)
}
