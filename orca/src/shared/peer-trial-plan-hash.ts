import { createHash } from 'node:crypto'
import { canonicalizePeerPlan, peerTrialPlanCanonicalJson } from './peer-trial-canonical'

/**
 * The plan hash a `peerLaunch` idempotency key is bound to (M0 §8.1).
 *
 * Key order in the submitted JSON is not part of the plan: the same plan typed with different
 * member order must not look like a different plan, and must not silently become one. So the hash
 * is over a canonical serialization — sorted keys, absent `undefined` members, arrays untouched.
 *
 * Canonicalization and the renderer's plan hash live in `peer-trial-canonical.ts` so the composer
 * and this bridge cannot disagree about what the plan is; only the digest implementation differs.
 */
export { canonicalizePeerPlan, peerTrialPlanCanonicalJson }

export function peerTrialPlanSha256(plan: unknown): string {
  return sha256Hex(peerTrialPlanCanonicalJson(plan))
}

/** The plan pins the raw task prompt by hash, so a rewrite after launch is detectable. */
export function peerTrialPromptSha256(prompt: string): string {
  return sha256Hex(prompt)
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}
