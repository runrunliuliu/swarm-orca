import { z } from 'zod'

export const BOT_BRIEFING_CHANGED_CHANNEL = 'bot-briefing:changed'

export const botBriefingSectionKind = z.enum([
  'auto-evolve',
  'worktrees',
  'quota',
  'bot-tasks'
])
export type BotBriefingSectionKind = z.infer<typeof botBriefingSectionKind>

/** Deep-link target carried by a briefing item; the renderer maps each kind to
 *  its existing navigation action. Kept provider-agnostic: no host paths. */
export const botBriefingTarget = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('auto-evolve'),
    view: z.enum(['overview', 'decisions', 'reviews', 'activity']),
    decisionKey: z.string().max(500).optional()
  }),
  z.object({
    kind: z.literal('worktree'),
    worktreeId: z.string().min(1).max(4096)
  }),
  z.object({ kind: z.literal('quota-routing') }),
  z.object({ kind: z.literal('bot-tasks') })
])
export type BotBriefingTarget = z.infer<typeof botBriefingTarget>

export const botBriefingItem = z.object({
  id: z.string().min(1).max(500),
  title: z.string().min(1).max(500),
  detail: z.string().max(2000).optional(),
  tone: z.enum(['neutral', 'warning', 'attention']).optional(),
  target: botBriefingTarget.optional()
})
export type BotBriefingItem = z.infer<typeof botBriefingItem>

export const botBriefingSection = z.object({
  kind: botBriefingSectionKind,
  items: z.array(botBriefingItem).max(200),
  /** Short path-free reason the section could not be aggregated; the section
   *  still renders (empty) so one missing source never blanks the briefing. */
  unavailable: z.string().max(500).optional()
})
export type BotBriefingSection = z.infer<typeof botBriefingSection>

export const botBriefing = z.object({
  schemaVersion: z.literal(1),
  /** Local calendar date (YYYY-MM-DD) the briefing belongs to. */
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  generatedAt: z.number(),
  sections: z.array(botBriefingSection).max(8)
})
export type BotBriefing = z.infer<typeof botBriefing>

export const botBriefingChangedEvent = z.object({
  generatedAt: z.number(),
  date: z.string()
})
export type BotBriefingChangedEvent = z.infer<typeof botBriefingChangedEvent>
