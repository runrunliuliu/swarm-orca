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

export const botContextAction = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('cold') }),
  z.object({ kind: z.literal('status') }),
  z.object({ kind: z.literal('list') }),
  z.object({
    kind: z.literal('create'),
    ...fields,
    goal: z.string().trim().min(1).max(4000).optional(),
    conversation: z.string().trim().min(1).max(64000).optional()
  }),
  z.object({ kind: z.literal('bind'), taskId: botTaskId }),
  z.object({
    kind: z.literal('update'),
    taskId: botTaskId,
    patch: z.object({ ...fields, status: z.enum(['active', 'paused']) }).partial()
  }),
  z.object({ kind: z.literal('archive'), taskId: botTaskId }),
  z.object({ kind: z.literal('snapshot') }),
  z.object({ kind: z.literal('review'), taskId: botTaskId, revision: z.string() })
])
export type BotContextAction = z.infer<typeof botContextAction>
export type BotContext = {
  hasHotTasks?: boolean
  current: BotTask | null
  tasks?: BotTask[]
  lastSnapshotAt: number | null
  revision: string | null
  conflict: boolean
}
