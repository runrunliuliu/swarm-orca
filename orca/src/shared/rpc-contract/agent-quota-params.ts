import { z } from 'zod'

// `/` is allowed for pi's `provider/model` launch selector (issue #324).
const launchSlug = z
  .string()
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._/-]*$/)
export const AutoEvolveCandidateParam = z
  .object({
    candidateId: z.string().min(1).max(256),
    // Any agent slug; the host's launch-spec registry fails closed for agents
    // without independently verifiable launch identity.
    agent: z.string().min(1).max(64),
    profile: launchSlug,
    modelId: launchSlug,
    poolId: z.string().min(1).max(256)
  })
  .strict()

export const AgentQuotaRecommendParams = z
  .object({
    autoEvolveCandidate: AutoEvolveCandidateParam.optional(),
    autoEvolvePoolConstraint: z
      .object({
        poolId: z.string().min(1).max(256).regex(/^\S+$/),
        launches: z
          .array(
            z
              .object({
                clientMutationId: z.string().min(1).max(128),
                terminalHandle: z.string().min(1).max(512)
              })
              .strict()
          )
          .min(1)
      })
      .strict()
      .optional(),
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
  .refine((p) => p.mode === 'auto' || (!p.autoEvolveCandidate && !p.autoEvolvePoolConstraint))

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
