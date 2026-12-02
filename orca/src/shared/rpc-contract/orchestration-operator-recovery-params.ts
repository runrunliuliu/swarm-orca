import { z } from 'zod'
import { requiredString } from './rpc-param-primitives'

/**
 * The operator deadline fallback carries who asked and why with every request, because the audit
 * row is the only durable record of both. Both are declarations: the runtime cannot prove who
 * typed them, so it records them beside the transport class it did observe.
 */
export const OperatorRecoveryScope = z
  .object({
    actor: z.string().max(200),
    reason: z.string().max(4000)
  })
  .strict()

/**
 * One Run and one Dispatch: the scope is what makes this path narrower than the Coordinator's own
 * control, so neither field may be derived from the caller's environment.
 */
export const OperatorRecoveryParams = z
  .object({
    run: requiredString('Missing --run'),
    dispatch: requiredString('Missing --dispatch'),
    operatorScope: OperatorRecoveryScope
  })
  .strict()
