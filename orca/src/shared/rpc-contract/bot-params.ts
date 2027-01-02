import { z } from 'zod'
import { botContextAction, botTabId } from '../bot-context'
import { botProposal } from '../native-chat-bot-proposal'
import { isTuiAgent } from '../tui-agent-config'
import type { TuiAgent } from '../tui-agent'

export const BotContextParams = z
  .object({
    tabId: botTabId,
    action: botContextAction
  })
  .strict()

const botAgent = z.custom<TuiAgent>(isTuiAgent, 'Unknown TUI agent')

export const BotTabCreateParams = z
  .object({
    // The requesting BOT tab when known; remote callers may omit it for a
    // fresh tab, so ownership is only asserted when a tabId is supplied.
    tabId: botTabId.optional(),
    prompt: z.string().trim().min(1).max(4000).optional(),
    agent: botAgent.optional(),
    cwd: z.string().trim().min(1).max(1024).optional()
  })
  .strict()

export const BotTabIdParams = z.object({ tabId: botTabId }).strict()

export const BotTabRelayParams = z
  .object({
    tabId: botTabId,
    agent: botAgent.optional(),
    closeSource: z.boolean().optional()
  })
  .strict()

export const BotProposalConfirmParams = z
  .object({
    tabId: botTabId,
    proposal: botProposal,
    // dispatch-worktree overrides; ignored by the other proposal kinds.
    agent: botAgent.optional(),
    // Explicit repo pick for dispatch-worktree; falls back to proposal.repo.
    repoId: z.string().trim().min(1).max(128).optional(),
    model: z
      .string()
      .trim()
      .max(128)
      .regex(/^[\w][\w./:-]*$/)
      .optional(),
    link: z.boolean().optional()
  })
  .strict()

export const BotWorkspaceParams = z
  .object({
    configuredBotCwd: z.string().trim().min(1).max(1024).nullable().optional()
  })
  .strict()
