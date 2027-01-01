import { isTuiAgent } from './tui-agent-config'
import type { TuiAgent } from './tui-agent'
import { isGitLabIssueUrl } from './new-workspace/workspace-source'
import { createNonSecureContextUuid } from './non-secure-context-uuid'
import { z } from 'zod'
import type { AgentLaunchResult } from './agent-launch-intent'
import type { AgentLaunchParams } from './rpc-contract/agent-launch-params'
import type { BotContext, BotContextAction } from './bot-context'
import type { Repo } from './repo-types'

function issueNumber(value: string): number {
  return Number(value.match(/(\d+)\/?$/)?.[1])
}

export const botIssue = z
  .string()
  .trim()
  .max(1024)
  .regex(/^(?:#[1-9]\d*|https:\/\/[\w.-]+(?::\d+)?\/(?:[\w.-]+\/)+issues\/[1-9]\d*\/?)$/)
  .refine((value) => Number.isSafeInteger(issueNumber(value)))
export const dispatchProposal = z
  .object({
    kind: z.literal('dispatch-worktree'),
    repo: z
      .string()
      .trim()
      .min(1)
      .max(1024)
      .regex(/^[^\p{Cc}]+$/u),
    issue: botIssue.optional(),
    branch: z
      .string()
      .trim()
      .max(160)
      .regex(/^[\w][\w./-]*$/)
      .refine(
        (branch) =>
          branch !== 'HEAD' &&
          !branch.includes('..') &&
          branch
            .split('/')
            .every(
              (part) =>
                part && !part.startsWith('.') && !part.endsWith('.') && !part.endsWith('.lock')
            )
      )
      .optional(),
    brief: z
      .string()
      .trim()
      .min(1)
      .max(4000)
      .refine((text) => !/\p{Cc}/u.test(text.replace(/[\n\t\r]/g, '')))
  })
  .strict()
export type DispatchProposal = z.infer<typeof dispatchProposal>
export const dispatchOptions = z.object({
  agent: z.custom<TuiAgent>(isTuiAgent, 'Unknown TUI agent').default('codex'),
  model: z
    .string()
    .trim()
    .max(128)
    .regex(/^[\w][\w./:-]*$/)
    .optional(),
  link: z.boolean().default(true)
})

export function canDispatch(repo: Repo): boolean {
  return (
    repo.kind !== 'folder' &&
    !repo.executionHostId?.startsWith('runtime:') &&
    !/(?:^|[\\/])\.orca[\\/]bot(?:[\\/]|$)/i.test([repo.path, repo.worktreeBasePath].join('/'))
  )
}

export function resolveBotRepo(repos: readonly Repo[], name: string): Repo | undefined {
  const matches = repos.filter((repo) => repo.displayName === name || repo.path === name)
  return matches.length === 1 && canDispatch(matches[0]) ? matches[0] : undefined
}

export async function dispatchBotWorktree(
  input: DispatchProposal,
  options: z.input<typeof dispatchOptions>,
  ports: {
    repo: Repo
    context: (action: BotContextAction) => Promise<BotContext>
    launch: (params: AgentLaunchParams) => Promise<AgentLaunchResult>
  }
): Promise<AgentLaunchResult> {
  const { issue, branch, brief } = dispatchProposal.parse(input)
  const { agent, model, link } = dispatchOptions.parse(options)
  const { repo, context, launch } = ports
  if (!canDispatch(repo)) {
    throw new Error('Select a registered Git repository outside BOT home.')
  }
  const { current } = await context({ kind: 'status' })
  const text = [link && current && `Task: ${current.title}`, issue && `Issue: ${issue}`, brief]
    .filter(Boolean)
    .join('\n\n')
  const result = await launch({
    agent,
    target: {
      kind: 'create-worktree',
      create: {
        repo: `id:${repo.id}`,
        name: `bot-${createNonSecureContextUuid().slice(0, 12)}`,
        branchNameOverride: branch,
        ...(issue &&
          (isGitLabIssueUrl(issue)
            ? { linkedGitLabIssue: issueNumber(issue) }
            : { linkedIssue: issueNumber(issue) })),
        activate: false
      }
    },
    prompt: { text, delivery: 'submit' },
    ...(model ? { sessionOptions: { model } } : {})
  })
  const warnings = [result.warning]
  if (!result.prompt || result.prompt.outcome === 'not-delivered') {
    warnings.push('Brief delivery unconfirmed. Check the worker before resending.')
  }
  if (link) {
    try {
      await context({
        kind: 'link',
        taskId: current?.taskId ?? null,
        title: brief.split(/[\r\n]/)[0].slice(0, 160),
        repo: repo.id,
        issue,
        worktree: result.worktreeId
      })
    } catch (error) {
      warnings.push(`Link manually. ${String(error)}`)
    }
  }
  return { ...result, warning: warnings.filter(Boolean).join(' ') || undefined }
}
