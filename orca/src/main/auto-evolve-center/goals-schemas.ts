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

// Issue #770 (Phase 2): proposal/direction wire shapes. The backend already
// sanitizes these payloads; the schema bounds them so a malformed snapshot
// field fails closed instead of reaching the renderer.
const ProposalChangeEntrySchema = z.object({
  id: z.string(),
  reason: z.string().nullable().optional(),
  evidenceIssues: z.array(z.number()).optional(),
  evidencePoolIds: z.array(z.string()).optional()
})

export const AutoEvolveGoalProposalSchema = z.object({
  id: z.string(),
  repo: z.string(),
  status: z.string(),
  baseVersion: z.number().nullable().optional(),
  targetVersion: z.number().nullable().optional(),
  createdAt: z.number().nullable().optional(),
  decidedAt: z.number().nullable().optional(),
  decisionMode: z.string().nullable().optional(),
  appliedVersion: z.number().nullable().optional(),
  edited: z.boolean().optional(),
  trigger: z
    .object({
      reasons: z.array(z.string()).optional(),
      snapshotName: z.string().nullable().optional(),
      unmatchedIssues: z.array(z.number()).optional(),
      unmatchedFingerprint: z.string().nullable().optional(),
      coreCounts: z.record(z.string(), z.number()).nullable().optional()
    })
    .nullable()
    .optional(),
  summary: z.string().optional(),
  draftGoals: z.array(AutoEvolveGoalSchema).optional(),
  changes: z
    .object({
      keep: z.array(ProposalChangeEntrySchema).optional(),
      update: z.array(ProposalChangeEntrySchema).optional(),
      defer: z.array(ProposalChangeEntrySchema).optional(),
      add: z.array(ProposalChangeEntrySchema).optional(),
      archive: z.array(ProposalChangeEntrySchema).optional()
    })
    .optional(),
  evidenceIssues: z.array(z.number()).optional(),
  evidencePoolIds: z.array(z.string()).optional(),
  proposedMatches: z
    .array(
      z.object({
        issue: z.number(),
        goalId: z.string(),
        reason: z.string()
      })
    )
    .optional(),
  expectedImpact: z
    .object({
      previewMode: z.string().nullable().optional(),
      disclaimer: z.string().nullable().optional(),
      counts: z.record(z.string(), z.number()).nullable().optional(),
      topItems: z
        .array(
          z.object({
            issue: z.number(),
            title: z.string().nullable().optional(),
            baselineRank: z.number().nullable().optional(),
            goalRank: z.number().nullable().optional(),
            headChange: z.enum(['promoted', 'demoted', 'same']).nullable().optional(),
            primaryGoal: z
              .object({
                id: z.string(),
                title: z.string(),
                priority: AutoEvolveGoalPrioritySchema,
                deferred: z.boolean()
              })
              .nullable()
              .optional(),
            reason: z.string().nullable().optional()
          })
        )
        .optional()
    })
    .nullable()
    .optional(),
  docWarnings: z.array(z.unknown()).optional()
})

export const AutoEvolveGoalsProposalEntrySchema = z.object({
  repo: z.string(),
  project: z.string().optional(),
  pending: AutoEvolveGoalProposalSchema.nullable(),
  history: z.array(AutoEvolveGoalProposalSchema),
  suppressed: z.array(z.unknown()).optional(),
  evaluate: z
    .object({
      running: z.boolean(),
      lastRunAt: z.number().nullable().optional(),
      lastFinishedAt: z.number().nullable().optional(),
      lastResult: z.string().nullable().optional(),
      lastError: z.string().nullable().optional(),
      lastTrigger: z.string().nullable().optional()
    })
    .optional(),
  error: z.string().nullable().optional()
})

export const AutoEvolveGoalsDirectionSchema = z.object({
  repo: z.string(),
  project: z.string().optional(),
  docPaths: z.array(z.string()),
  summary: z.string(),
  updatedAt: z.number().nullable(),
  configured: z.boolean(),
  error: z.string().nullable().optional()
})

