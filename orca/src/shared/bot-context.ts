import { botIssue } from './bot-dispatch'
import { z } from 'zod'

export const BOT_CONTEXT_CHANGED_CHANNEL = 'bot-context:changed'

export const botTabId = z
  .string()
  .regex(/^[a-zA-Z0-9_-]{1,128}$/)
  .refine((id) => !/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(id))
export const botTaskId = z.string().regex(/^\d{8}-[a-z0-9-]{1,48}-[a-f0-9]{4,16}$/)
const title = z
  .string()
  .trim()
  .min(1)
  .max(160)
  .regex(/^[^\r\n]+$/)
const links = z.array(z.string().max(1024)).max(100).optional()
const fields = {
  title,
  linkedRepos: links,
  linkedIssues: links,
  linkedWorktrees: links
}
export const botTask = z.object({
  ...fields,
  taskId: botTaskId,
  status: z.enum(['active', 'paused', 'done']),
  updatedAt: z.number()
})
export type BotTask = z.infer<typeof botTask>

export const botSession = z.object({
  taskId: botTaskId,
  lastSnapshotAt: z.number(),
  revision: z.string(),
  reviewed: z.string()
})
export type BotSession = z.infer<typeof botSession>

export const botDocKind = z.enum(['goal', 'context', 'profile'])
export type BotDocKind = z.infer<typeof botDocKind>

const snapshotId = z.string().regex(/^\d{13}$/)

export function normalizeBotTaskTitle(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[\p{P}\s]+/gu, ' ')
    .trim()
}

export const botContextAction = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('cold') }),
  z.object({ kind: z.literal('status') }),
  z.object({ kind: z.literal('list') }),
  z.object({
    kind: z.literal('create'),
    ...fields,
    goal: z.string().trim().min(1).max(4000).optional(),
    conversation: z.string().trim().min(1).max(64000).optional(),
    allowDuplicate: z.boolean().optional()
  }),
  z.object({ kind: z.literal('bind'), taskId: botTaskId }),
  z.object({
    kind: z.literal('update'),
    taskId: botTaskId,
    patch: z.object({ ...fields, status: z.enum(['active', 'paused']) }).partial()
  }),
  z.object({
    kind: z.literal('link'),
    taskId: botTaskId.nullable(),
    title: title.optional(),
    repo: z.string().min(1).max(1024).optional(),
    issue: botIssue.optional(),
    worktree: z.string().min(1).max(1024).optional(),
    remove: z.boolean().optional()
  }),
  z.object({ kind: z.literal('archive'), taskId: botTaskId }),
  z.object({ kind: z.literal('snapshot') }),
  z.object({ kind: z.literal('review'), taskId: botTaskId, revision: z.string() }),
  z.object({ kind: z.literal('read-doc'), docKind: botDocKind }),
  z.object({
    kind: z.literal('write-doc'),
    docKind: botDocKind,
    content: z.string().max(4 * 1024 * 1024),
    expectedRevision: z.string().regex(/^[a-f0-9]{64}$/)
  }),
  z.object({ kind: z.literal('list-snapshots'), snapshotId: snapshotId.optional() }),
  z.object({ kind: z.literal('restore-snapshot'), snapshotId })
])
export type BotContextAction = z.infer<typeof botContextAction>

// Resolve inside the store queue so concurrent tabs never replace each other's links.
export function resolveBotTaskLink(
  current: BotTask | null,
  action: Extract<BotContextAction, { kind: 'link' }>
): Extract<BotContextAction, { kind: 'create' | 'update' }> {
  if (!action.issue && !action.worktree) {
    throw new Error('Specify an issue or worktree')
  }
  function change(existing: string[] = [], value?: string): string[] {
    if (!value) {
      return existing
    }
    return action.remove
      ? existing.filter((item) => item !== value)
      : [...new Set([...existing, value])]
  }
  const patch = {
    linkedRepos: change(current?.linkedRepos, action.repo),
    linkedIssues: change(current?.linkedIssues, action.issue),
    linkedWorktrees: change(current?.linkedWorktrees, action.worktree)
  }
  if (current) {
    return { kind: 'update', taskId: current.taskId, patch }
  }
  if (!action.title || action.remove) {
    throw new Error('Bind a task first')
  }
  return { kind: 'create', title: action.title, allowDuplicate: true, ...patch }
}

export type BotMemoryDoc = {
  docKind: BotDocKind
  content: string
  revision: string
  updatedAt: number | null
}
export type BotSnapshotEntry = {
  snapshotId: string
  createdAt: number
  bytes: number
  taskTitle: string | null
  taskUpdatedAt: number | null
}
export type BotSnapshotContent = {
  snapshotId: string
  goal: string
  context: string
}
export type BotContext = {
  hasHotTasks?: boolean
  current: BotTask | null
  tasks?: BotTask[]
  lastSnapshotAt: number | null
  revision: string | null
  conflict: boolean
  doc?: BotMemoryDoc
  docConflict?: BotMemoryDoc
  duplicateCandidates?: BotTask[]
  snapshots?: BotSnapshotEntry[]
  snapshot?: BotSnapshotContent
}
