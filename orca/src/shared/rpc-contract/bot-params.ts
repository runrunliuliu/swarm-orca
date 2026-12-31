import { z } from 'zod'
import { botContextAction, botTabId } from '../bot-context'

export const BotContextParams = z
  .object({
    tabId: botTabId,
    action: botContextAction
  })
  .strict()

export const BotTabCreateParams = z
  .object({
    tabId: botTabId,
    prompt: z.string().trim().min(1).max(4000).optional()
  })
  .strict()
