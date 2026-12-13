import { z } from 'zod'

export const AgentQuotaRecommendParams = z
  .object({
    taskTier: z.enum(['light', 'standard', 'heavy']).optional(),
    requiredCapabilities: z.array(z.string().min(1).max(128)).max(64).optional()
  })
  .strict()

export const AgentQuotaListCandidatesParams = z
  .object({
    worktree: z
      .unknown()
      .transform((v) => (typeof v === 'string' ? v : ''))
      .pipe(z.string().min(1, 'Missing worktree selector'))
  })
  .strict()
