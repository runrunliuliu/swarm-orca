import { z } from 'zod'

export const AgentQuotaRecommendParams = z
  .object({
    taskTier: z.enum(['light', 'standard', 'heavy']).optional(),
    requiredCapabilities: z.array(z.string().min(1).max(128)).max(64).optional()
  })
  .strict()
