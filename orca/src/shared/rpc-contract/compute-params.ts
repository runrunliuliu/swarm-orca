import { z } from 'zod'

/**
 * Action params are intentionally open: `providerOptions` and provider-specific
 * fields pass through to the adapter untouched, so the schema pins only the
 * platform-level keys the service itself consumes.
 */
export const ComputeActionParams = z
  .object({
    provider: z.string().min(1).optional(),
    providerOptions: z.record(z.string(), z.unknown()).optional()
  })
  .passthrough()

export const ComputeProvidersParams = z.object({}).strict()

export const ComputeGuardrailsSetParams = z
  .object({
    allowedTiers: z.array(z.string().min(1)).optional(),
    maxConcurrentSessions: z.number().int().positive().optional(),
    autoStopIdleMinutes: z.number().int().positive().optional(),
    budgetLimit: z
      .object({
        unit: z.string().min(1),
        maxAmount: z.number().positive()
      })
      .strict()
      .optional()
  })
  .strict()
