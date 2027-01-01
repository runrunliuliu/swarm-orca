// The BOT assistant appends one fenced `bot-proposal` block to a reply when it
// wants a lightweight task suggestion the user can accept with a click instead
// of typing. Structured clients strip the fence from the prose and render it as
// an inline card; plain terminals just see the fenced JSON, which stays
// readable because the payload is a single line.
//
// The fence is the whole protocol: no background classifier, no extra model
// call — the agent decides, this module only parses what it wrote.

import { dispatchProposal } from './bot-dispatch'
import { z } from 'zod'

export const botProposal = z.discriminatedUnion('kind', [
  dispatchProposal,
  z.object({
    kind: z.literal('save-task'),
    title: z.string().trim().min(1).max(160),
    goal: z.string().trim().min(1).max(4000).optional()
  }),
  z.object({
    kind: z.literal('new-tab'),
    topic: z.string().trim().min(1).max(4000).optional(),
    boundTask: z.string().trim().min(1).max(160).optional()
  })
])
export type BotProposal = z.infer<typeof botProposal>

const FENCE_PATTERN = /```bot-proposal[^\S\r\n]*\r?\n([\s\S]*?)```/g

function parseFencePayload(payload: string): BotProposal | null {
  try {
    const parsed = botProposal.safeParse(JSON.parse(payload.trim()))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

/** Removes every valid `bot-proposal` fence from `text` and returns the last
 *  parsed proposal (proposals belong at the end of a reply, so the last one
 *  wins). Invalid fences stay in the text — they are the agent's own words and
 *  hiding them would lose information. */
export function extractBotProposal(text: string): {
  text: string
  proposal: BotProposal | null
} {
  let proposal: BotProposal | null = null
  let cleaned = ''
  let cursor = 0
  for (const match of text.matchAll(FENCE_PATTERN)) {
    const parsed = parseFencePayload(match[1] ?? '')
    if (!parsed) {
      continue
    }
    proposal = parsed
    cleaned += text.slice(cursor, match.index)
    cursor = match.index + match[0].length
  }
  if (proposal === null) {
    return { text, proposal: null }
  }
  cleaned += text.slice(cursor)
  return { text: cleaned.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trimEnd(), proposal }
}
