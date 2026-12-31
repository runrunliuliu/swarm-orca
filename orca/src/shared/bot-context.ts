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
