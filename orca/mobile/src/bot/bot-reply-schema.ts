import { z } from 'zod'
import { salvagedOptional } from '../../../src/shared/zod-salvage'

// Checked against `bot.status`, `bot.agents`, `bot.tab.create` and
// `bot.proposal.confirm` in src/main/runtime/rpc/methods/bot.ts and the result
// types in src/shared/bot-remote.ts. Fields the card does not read stay loose
// rather than growing a second decoder that could disagree with the host.

const botTaskSchema = z.looseObject({
  taskId: salvagedOptional('taskId', z.string()),
  title: salvagedOptional('title', z.string()),
  status: salvagedOptional('status', z.string()),
  updatedAt: salvagedOptional('updatedAt', z.number())
})

export const botStatusTabSchema = z.looseObject({
  tabId: z.string(),
  kind: z.enum(['agent-session', 'terminal', 'other']),
  title: salvagedOptional('title', z.string().nullable()),
  agent: salvagedOptional('agent', z.string().nullable()),
  model: salvagedOptional('model', z.string().nullable()),
  state: salvagedOptional('state', z.string().nullable()),
  isActive: salvagedOptional('isActive', z.boolean()),
  task: salvagedOptional('task', botTaskSchema.nullable())
})
export type BotStatusTab = z.output<typeof botStatusTabSchema>

export const botStatusSchema = z.looseObject({
  worktreeId: salvagedOptional('worktreeId', z.string()),
  activeTabId: salvagedOptional('activeTabId', z.string().nullable()),
  tabs: salvagedOptional('tabs', z.array(botStatusTabSchema))
})
export type BotStatusReply = z.output<typeof botStatusSchema>

export const botAgentsSchema = z.looseObject({
  agents: salvagedOptional('agents', z.array(z.string())),
  defaultAgent: salvagedOptional('defaultAgent', z.string().nullable()),
  recommended: salvagedOptional(
    'recommended',
    z
      .looseObject({
        tier: z.enum(['heavy', 'standard']),
        agent: z.string(),
        model: salvagedOptional('model', z.string().nullable())
      })
      .nullable()
  ),
  degradedReason: salvagedOptional('degradedReason', z.string().nullable())
})
export type BotAgentsReply = z.output<typeof botAgentsSchema>

export const botTabCreateResultSchema = z.looseObject({
  tabId: z.string()
})

export const botProposalConfirmResultSchema = z.discriminatedUnion('kind', [
  z.looseObject({ kind: z.literal('save-task'), context: z.unknown() }),
  z.looseObject({ kind: z.literal('new-tab'), tabId: z.string() }),
  z.looseObject({ kind: z.literal('dispatch-worktree'), result: z.unknown() })
])
export type BotProposalConfirmReply = z.output<typeof botProposalConfirmResultSchema>
