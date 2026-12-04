import { z } from 'zod'

/**
 * The Worker launch pin, in one place (#169).
 *
 * The frozen `peer-trial-v1` plan and the host preset a compose request resolves from must carry
 * the *same* pin; `swarm/peer_swarm/plan.py` applies the same rules on the Runner side. Keeping one
 * schema here means the preset cannot quietly keep the replaced `profile` field and then fail when
 * the plan it produced reaches the bridge.
 *
 * - `agent` and `model` are required. A Worker started without a pinned model runs the host's own
 *   agent configuration, which is default drift rather than the plan the operator approved.
 * - `backendVariant` is Trae's Max/standard switch, so it is refused for any other agent instead of
 *   being sent as a flag that agent does not read. `effort` is refused for Pi, whose thinking ladder
 *   the CLI deliberately does not rewrite into a Trae effort value.
 * - which agent/model/effort/variant combinations exist is the runtime's per-model catalog at
 *   dispatch; that refusal aborts the group and no default is invented for it here.
 *
 * This module deliberately imports only `zod`: the compose preset types are shared with the
 * renderer, which must not pull in `node:path` or an RPC contract module.
 */
const Id = (pattern: RegExp, message: string): z.ZodString => z.string().regex(pattern, message)

const AgentId = Id(/^[a-z0-9][a-z0-9._-]{0,63}$/, 'expected an Orca agent id such as trae or codex')
const ModelId = Id(/^[A-Za-z0-9][A-Za-z0-9._:+@/-]{0,127}$/, 'expected a provider model id')
const EffortId = Id(/^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/, 'expected a reasoning effort')

export const PeerTrialRuntimeSchema = z
  .object({
    cli: z.string().min(1).max(64),
    agent: AgentId,
    model: ModelId,
    effort: EffortId.optional(),
    backendVariant: z.enum(['max', 'standard']).optional()
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.backendVariant !== undefined && value.agent !== 'trae') {
      ctx.addIssue({
        code: 'custom',
        path: ['backendVariant'],
        message: "runtime.backendVariant is Trae's Max/standard switch, not an option of this agent."
      })
    }
    if (value.effort !== undefined && value.agent === 'pi') {
      ctx.addIssue({
        code: 'custom',
        path: ['effort'],
        message: 'runtime.effort is not applicable to Pi; its thinking ladder is not a Trae effort.'
      })
    }
  })
