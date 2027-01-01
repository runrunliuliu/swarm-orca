import {
  dispatchBotWorktree,
  resolveBotRepo,
  dispatchProposal,
  dispatchOptions,
  botIssue
} from '../../shared/bot-dispatch'
import type { AgentLaunchResult } from '../../shared/agent-launch-intent'
import type { RuntimeRepoList } from '../../shared/runtime-types'
import type { Worktree } from '../../shared/worktree/types'
import { readFile } from 'node:fs/promises'
import { botDocKind, type BotContext, type BotDocKind } from '../../shared/bot-context'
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
  if (result.duplicateCandidates?.length) {
    const candidates = result.duplicateCandidates
      .map((task) => `  ${task.taskId} · ${task.title} · ${task.status}`)
      .join('\n')
    return `duplicate task title — bind an existing task or rerun with --allow-duplicate:\n${candidates}`
  }
  if (!result.current) {
    return 'unbound'
  }
  const synced = result.lastSnapshotAt
    ? ` · synced ${new Date(result.lastSnapshotAt).toISOString()}`
    : ''
  return `bound ${result.current.taskId} — ${result.current.title}${synced}`
}

function formatBotTaskList(result: BotContext): string {
  const tasks = result.tasks ?? []
  if (tasks.length === 0) {
    return 'no tasks'
  }
  return tasks
    .map(
      (task) =>
        `${task.taskId} · ${task.title} · ${task.status} · ${new Date(task.updatedAt).toISOString()}`
    )
    .join('\n')
}

function formatBotMemoryDoc(result: BotContext): string {
  return result.doc?.content ?? ''
}

export const BOT_HANDLERS: Record<string, CommandHandler> = {
  'bot task dispatch': async ({ flags, client, json }) => {
    const tabId = requireBotTabId()
    const input = dispatchProposal.parse({
      kind: 'dispatch-worktree',
      repo: getRequiredStringFlag(flags, 'repo'),
      brief: getRequiredStringFlag(flags, 'brief'),
      issue: getOptionalStringFlag(flags, 'issue'),
      branch: getOptionalStringFlag(flags, 'branch')
    })
    const options = dispatchOptions.parse({
      agent: getOptionalStringFlag(flags, 'agent'),
      model: getOptionalStringFlag(flags, 'model'),
      link: !flags.has('no-link')
    })
    const list = await client.call<RuntimeRepoList>('repo.list')
    const repo = resolveBotRepo(list.result.repos, input.repo)
    if (!repo) {
      throw new RuntimeClientError(
        'invalid_argument',
        'Unknown, ambiguous or unavailable Git repository. Use an exact registered path.'
      )
    }
    const result = await dispatchBotWorktree(input, options, {
      repo,
      context: async (action) =>
        (await client.call<BotContext>('bot.context', { tabId, action })).result,
      launch: async (params) =>
        (await client.call<AgentLaunchResult>('agent.launch', params, { timeoutMs: 600000 })).result
    })
    printResult({ ...list, result }, json, (value) =>
      [value.worktreeId, value.warning].filter(Boolean).join('\n')
    )
  },
  'bot task link': async ({ flags, client, json }) => {
    const tabId = requireBotTabId()
    const issue = botIssue.optional().parse(getOptionalStringFlag(flags, 'issue'))
    const selector = getOptionalStringFlag(flags, 'worktree')
    const remove = flags.get('remove') === true
    if (!issue && !selector) {
      throw new RuntimeClientError('invalid_argument', 'Specify --issue or --worktree')
    }
    const { current } = (
      await client.call<BotContext>('bot.context', { tabId, action: { kind: 'status' } })
    ).result
    if (!current) {
      throw new RuntimeClientError('invalid_argument', 'Bind a BOT task first')
    }
    const tree =
      selector && !remove
        ? (await client.call<{ worktree: Worktree }>('worktree.show', { worktree: selector }))
            .result.worktree
        : undefined
    const response = await client.call<BotContext>('bot.context', {
      tabId,
      action: {
        kind: 'link',
        taskId: current.taskId,
        issue,
        worktree: tree?.id ?? selector?.replace(/^id:/, ''),
        repo: tree?.repoId,
        remove
      }
    })
    printResult(response, json, formatBotContext)
  },
  'bot task status': async ({ client, json }) => {
    const response = await client.call<BotContext>('bot.context', {
      tabId: requireBotTabId(),
      action: { kind: 'status' }
    })
    printResult(response, json, formatBotContext)
  },
  'bot task list': async ({ client, json }) => {
    const response = await client.call<BotContext>('bot.context', {
      tabId: requireBotTabId(),
      action: { kind: 'list' }
    })
    printResult(response, json, formatBotTaskList)
  },
  'bot task create': async ({ flags, client, json }) => {
    const title = getRequiredStringFlag(flags, 'title')
    const goal = getOptionalStringFlag(flags, 'goal')
    const contextFile = getOptionalStringFlag(flags, 'context-file')
    const allowDuplicate = flags.get('allow-duplicate') === true
    const conversation = contextFile ? await readContextFile(contextFile) : undefined
    const response = await client.call<BotContext>('bot.context', {
      tabId: requireBotTabId(),
      action: {
        kind: 'create',
        title,
        ...(goal ? { goal } : {}),
        ...(conversation ? { conversation } : {}),
        ...(allowDuplicate ? { allowDuplicate: true } : {})
      }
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
  'bot memory show': async ({ flags, client, json }) => {
    const parsed = botDocKind.safeParse(getOptionalStringFlag(flags, 'doc') ?? 'context')
    if (!parsed.success) {
      throw new RuntimeClientError(
        'invalid_argument',
        '--doc must be one of: goal, context, profile'
      )
    }
    const docKind: BotDocKind = parsed.data
    const response = await client.call<BotContext>('bot.context', {
      tabId: requireBotTabId(),
      action: { kind: 'read-doc', docKind }
    })
    printResult(response, json, formatBotMemoryDoc)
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
