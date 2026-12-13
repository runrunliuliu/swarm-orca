import { z } from 'zod'

export const AgentQuotaRecommendParams = z
  .object({
    taskTier: z.enum(['light', 'standard', 'heavy']).optional(),
    requiredCapabilities: z.array(z.string().min(1).max(128)).max(64).optional(),
    // 'auto' is the auto-evolve request: admission gates, launch-path
    // verification and fail-closed evidence rules apply. Absent/'advisory'
    // keeps the ordinary recommendation behavior unchanged.
    mode: z.enum(['advisory', 'auto']).optional(),
    // Auto-evolve binds the selected candidate quadruple to this id; the
    // matching worktree.create (same clientMutationId + launchSource
    // 'auto_evolve') reuses it instead of re-ranking.
    clientMutationId: z.string().min(1).max(128).optional()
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

/** Post-launch check for a terminal the auto-evolve gate approved (AE-02).
 *  The caller names only the handle; the host reads the real agent status
 *  itself and never trusts a client-reported model. */
export const AgentQuotaLaunchOutcomeParams = z
  .object({
    terminalHandle: z.string().min(1)
  })
  .strict()
