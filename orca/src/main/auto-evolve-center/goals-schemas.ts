import { z } from 'zod'

export const AutoEvolveGoalPrioritySchema = z.enum(['P0', 'P1', 'P2', 'P3'])

export const AutoEvolveGoalMatchSchema = z.object({
  labels: z.array(z.string()),
  keywords: z.array(z.string())
})

export const AutoEvolveGoalSchema = z.object({
  id: z.string(),
  title: z.string(),
  priority: AutoEvolveGoalPrioritySchema,
  match: AutoEvolveGoalMatchSchema,
  metrics: z.array(z.string()),
  deferred: z.boolean(),
  reason: z.string().nullable().optional()
})

export const AutoEvolveGoalSummarySchema = AutoEvolveGoalSchema.omit({
  match: true,
  metrics: true
}).extend({
  via: z.array(z.string()),
  judgementVersion: z.number().nullable().optional()
})

export const AutoEvolveGoalRankRowSchema = z.object({
  issue: z.number(),
  title: z.string().optional(),
  url: z.string().optional(),
  priority: z.string().optional(),
  state: z.string().optional(),
  admitted: z.boolean(),
  baselineRank: z.number().nullable(),
  goalRank: z.number().nullable(),
  headChange: z.enum(['promoted', 'demoted', 'same']).nullable(),
  goalVersion: z.number().nullable(),
  matchedGoals: z.array(AutoEvolveGoalSummarySchema),
  primaryGoal: z
    .object({
      id: z.string(),
      title: z.string(),
      priority: AutoEvolveGoalPrioritySchema,
      deferred: z.boolean()
    })
    .nullable(),
  deferred: z.boolean(),
  deferredReason: z.string().nullable(),
  rankReason: z.string().nullable().optional(),
  reasons: z.array(z.string())
})

export const AutoEvolveGoalsComparisonSchema = z.object({
  status: z.enum(['active', 'empty', 'unconfigured', 'invalid']),
  version: z.number().nullable(),
  at: z.number().nullable(),
  updatedBy: z.string().nullable(),
  authoritative: z.boolean(),
  error: z.string().nullable(),
  goals: z.array(AutoEvolveGoalSchema),
  counts: z.object({
    goals: z.number(),
    deferred: z.number(),
    admitted: z.number(),
    matchedAdmitted: z.number(),
    deferredHits: z.number(),
    headChanged: z.number(),
    notAdmitted: z.number()
  }),
  ranking: z.array(AutoEvolveGoalRankRowSchema).nullable(),
  rankingSource: z.enum(['agent', 'baseline', 'baseline_fallback']).nullable().optional(),
  rankingReason: z.string().nullable().optional(),
  snapshotPath: z.string().optional(),
  snapshotAt: z.number().nullable().optional(),
  planStatus: z.string().nullable().optional()
})

export const AutoEvolveGoalsStatsSchema = z.object({
  schemaVersion: z.number(),
  configured: z.boolean(),
  versions: z.array(
    z.object({
      version: z.number(),
      at: z.number(),
      updatedBy: z.string().nullable(),
      authoritative: z.boolean(),
      goals: z.number(),
      deferred: z.number()
    })
  ),
  stats: z.array(
    z.object({
      version: z.number().nullable(),
      label: z.string(),
      at: z.number().nullable(),
      sampleSize: z.number(),
      completed: z.number(),
      failed: z.number(),
      inProgress: z.number(),
      completionRate: z.number().nullable(),
      avgDurationMs: z.number().nullable(),
      durationUnknown: z.number(),
      interventionRate: z.number().nullable(),
      interventionUnknown: z.number()
    })
  ),
  methodology: z.string()
})

export const AutoEvolveGoalsProjectSchema = z.object({
  repo: z.string(),
  project: z.string().optional(),
  status: z.enum(['active', 'empty', 'unconfigured', 'invalid']),
  error: z.string().nullable().optional(),
  current: z
    .object({
      version: z.number().nullable(),
      at: z.number().nullable(),
      updatedBy: z.string().nullable(),
      authoritative: z.boolean(),
      goals: z.array(AutoEvolveGoalSchema)
    })
    .nullable(),
  comparison: AutoEvolveGoalsComparisonSchema.nullable(),
  stats: AutoEvolveGoalsStatsSchema.nullable()
})

export const AutoEvolveGoalsIndexEntrySchema = z.object({
  repo: z.string(),
  project: z.string().optional(),
  goalsVersion: z.number().nullable(),
  goalCount: z.number(),
  deferredCount: z.number()
})

