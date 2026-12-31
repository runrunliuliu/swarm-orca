import { readFile } from 'node:fs/promises'
import type { BotContext } from '../../shared/bot-context'
import type { CommandHandler } from '../dispatch'
import { getOptionalStringFlag, getRequiredStringFlag } from '../flags'
import { printResult } from '../format'
import { RuntimeClientError } from '../runtime-client'

const BOT_TAB_ID_ENV = 'ORCA_TAB_ID'
const BOT_CONVERSATION_LIMIT = 64000

function requireBotTabId(): string {
  const tabId = process.env[BOT_TAB_ID_ENV]?.trim()
  if (!tabId) {
    throw new RuntimeClientError(
      'invalid_argument',
      `${BOT_TAB_ID_ENV} is not set; run this command inside a BOT terminal tab.`
    )
  }
  return tabId
}

async function readContextFile(path: string): Promise<string> {
  let content: string
  try {
    content = await readFile(path, 'utf8')
  } catch {
    throw new RuntimeClientError('invalid_argument', `Cannot read --context-file: ${path}`)
  }
  const conversation = content.trim().slice(-BOT_CONVERSATION_LIMIT)
  if (!conversation) {
    throw new RuntimeClientError('invalid_argument', `--context-file is empty: ${path}`)
  }
  return conversation
}

function formatBotContext(result: BotContext): string {
  if (!result.current) {
    return 'unbound'
  }
  const synced = result.lastSnapshotAt
    ? ` · synced ${new Date(result.lastSnapshotAt).toISOString()}`
    : ''
  return `bound ${result.current.taskId} — ${result.current.title}${synced}`
}

export const BOT_HANDLERS: Record<string, CommandHandler> = {
  'bot task status': async ({ client, json }) => {
    const response = await client.call<BotContext>('bot.context', {
      tabId: requireBotTabId(),
      action: { kind: 'status' }
    })
    printResult(response, json, formatBotContext)
  },
  'bot task create': async ({ flags, client, json }) => {
    const title = getRequiredStringFlag(flags, 'title')
    const goal = getOptionalStringFlag(flags, 'goal')
    const contextFile = getOptionalStringFlag(flags, 'context-file')
    const conversation = contextFile ? await readContextFile(contextFile) : undefined
    const response = await client.call<BotContext>('bot.context', {
      tabId: requireBotTabId(),
      action: { kind: 'create', title, ...(goal ? { goal } : {}), ...(conversation ? { conversation } : {}) }
    })
    printResult(response, json, formatBotContext)
  },
  'bot task bind': async ({ flags, client, json }) => {
    const taskId = getRequiredStringFlag(flags, 'task')
    const response = await client.call<BotContext>('bot.context', {
      tabId: requireBotTabId(),
      action: { kind: 'bind', taskId }
    })
    printResult(response, json, formatBotContext)
  },
  'bot tab create': async ({ flags, client, json }) => {
    const prompt = getOptionalStringFlag(flags, 'prompt')
    const response = await client.call<{ tabId: string }>('bot.tab.create', {
      tabId: requireBotTabId(),
      ...(prompt ? { prompt } : {})
    })
    printResult(response, json, (result) => `created tab ${result.tabId}`)
  }
}
