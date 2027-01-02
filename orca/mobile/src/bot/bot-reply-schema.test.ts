import { describe, expect, it } from 'vitest'
import type { z } from 'zod'
import {
  botAgentsSchema,
  botProposalConfirmResultSchema,
  botStatusSchema,
  botTabCreateResultSchema
} from './bot-reply-schema'

function reads<T>(schema: z.ZodType<T, unknown>, value: unknown): T {
  const parsed = schema.safeParse(value)
  if (!parsed.success) {
    throw new Error(`expected a readable reply: ${parsed.error.message}`)
  }
  return parsed.data
}

describe('bot reply schemas', () => {
  it('reads the bot.status shape the host sends', () => {
    const reply = reads(botStatusSchema, {
      worktreeId: '__orca_bot__',
      activeTabId: 'tab-1',
      tabs: [
        {
          tabId: 'tab-1',
          kind: 'agent-session',
          title: 'Fix the flake',
          agent: 'codex',
          isActive: true,
          task: { taskId: 't1', title: 'Fix the flake', status: 'active', updatedAt: 1 }
        }
      ]
    })
    expect(reply.tabs?.[0]?.task?.title).toBe('Fix the flake')
  })

  it('salvages an unreadable optional field instead of refusing the reply', () => {
    const reply = reads(botStatusSchema, {
      worktreeId: '__orca_bot__',
      activeTabId: 'tab-1',
      tabs: [{ tabId: 'tab-1', kind: 'terminal', title: 42, agent: null, isActive: true }]
    })
    expect(reply.tabs?.[0]?.tabId).toBe('tab-1')
  })

  it('reads bot.agents recommendations and degradation', () => {
    const reply = reads(botAgentsSchema, {
      agents: ['codex', 'claude'],
      defaultAgent: 'codex',
      recommended: { tier: 'heavy', agent: 'claude', model: 'opus' },
      degradedReason: null
    })
    expect(reply.recommended?.agent).toBe('claude')
    expect(
      reads(botAgentsSchema, { degradedReason: 'no-eligible-candidate' }).recommended
    ).toBeUndefined()
  })

  it('reads every bot.proposal.confirm outcome kind', () => {
    expect(
      reads(botProposalConfirmResultSchema, { kind: 'new-tab', tabId: 'tab-9' }).kind
    ).toBe('new-tab')
    expect(
      reads(botProposalConfirmResultSchema, { kind: 'save-task', context: {} }).kind
    ).toBe('save-task')
    expect(
      reads(botProposalConfirmResultSchema, { kind: 'dispatch-worktree', result: {} }).kind
    ).toBe('dispatch-worktree')
  })

  it('reads the bot.tab.create result', () => {
    expect(reads(botTabCreateResultSchema, { tabId: 'tab-3' }).tabId).toBe('tab-3')
  })
})
