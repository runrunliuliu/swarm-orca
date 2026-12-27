import { z } from 'zod'
import { isTuiAgent } from '../tui-agent-config'
import type { TuiAgent } from '../tui-agent'

/**
 * The `orchestration.mentoredPair*` request envelopes (issue #599).
 *
 * These are the runtime's narrow CRUD surface for mentored-pair state: the renderer bar, the
 * delivery gate and `auto-evolve` all read and write the same `mentored_pairs` rows instead of
 * keeping private copies. Objects are strict — an unknown member is a caller bug, not something
 * to strip silently.
 */

const MentoredPairTerminalSchema = z
  .object({
    handle: z.string().min(1),
    ptyId: z.string().min(1),
    incarnationId: z.string().min(1).nullable(),
    executionHostId: z.string().min(1).nullable()
  })
  .strict()

/** The stored row as every reader sees it; `updatedAt` is runtime-owned, never caller-sent. */
export const MentoredPairRecordSchema = z
  .object({
    worktreeId: z.string().min(1),
    runId: z.string().min(1),
    worker: MentoredPairTerminalSchema,
    mentor: MentoredPairTerminalSchema,
    workerAgent: z.custom<TuiAgent>(isTuiAgent),
    mentorAgent: z.custom<TuiAgent>(isTuiAgent),
    mentorModel: z.string().min(1).nullable(),
    layout: z.enum(['split', 'tabs']),
    status: z.enum(['active', 'released']),
    source: z.enum(['ui', 'auto_evolve']),
    releasedAt: z.number().int().nonnegative().nullable(),
    lastTurnCount: z.number().int().nonnegative().nullable(),
    barDismissed: z.boolean(),
    createdAt: z.number().int().nonnegative(),
    updatedAt: z.number().int().nonnegative()
  })
  .strict()

export const MentoredPairSchema = MentoredPairRecordSchema.omit({ updatedAt: true }).refine(
  ({ worker, mentor }) => worker.handle !== mentor.handle,
  { message: 'worker and mentor must be different terminals' }
)

export const MentoredPairUpsertParams = z
  .object({
    pair: MentoredPairSchema,
    // One-time localStorage migration: an existing runtime row always wins.
    onlyIfAbsent: z.boolean().optional()
  })
  .strict()

export const MentoredPairPatchSchema = z
  .object({
    status: z.enum(['active', 'released']).optional(),
    releasedAt: z.number().int().nonnegative().nullable().optional(),
    lastTurnCount: z.number().int().nonnegative().nullable().optional(),
    barDismissed: z.boolean().optional()
  })
  .strict()

export const MentoredPairPatchParams = z
  .object({
    worktreeId: z.string().min(1),
    // Stale-writer guard: a patch only lands while the row still belongs to this Run, so an
    // old recycle cannot release a pair that was re-enabled under a new Run.
    runId: z.string().min(1),
    patch: MentoredPairPatchSchema
  })
  .strict()

export const MentoredPairListParams = z
  .object({
    worktreeId: z.string().min(1).optional()
  })
  .strict()

export const MentoredPairDeleteParams = z
  .object({
    worktreeId: z.string().min(1)
  })
  .strict()
