import { createHash } from 'node:crypto'

/**
 * The plan hash a `peerLaunch` idempotency key is bound to (M0 §8.1).
 *
 * Key order in the submitted JSON is not part of the plan: the same plan typed with different
 * member order must not look like a different plan, and must not silently become one. So the hash
 * is over a canonical serialization — sorted keys, absent `undefined` members, arrays untouched.
 */
export function canonicalizePeerPlan(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizePeerPlan)
  }
  if (!value || typeof value !== 'object') {
    return value
  }
  const source = value as Record<string, unknown>
  const result: Record<string, unknown> = {}
  for (const key of Object.keys(source).sort()) {
    if (source[key] !== undefined) {
      result[key] = canonicalizePeerPlan(source[key])
    }
  }
  return result
}

export function peerTrialPlanCanonicalJson(plan: unknown): string {
  return JSON.stringify(canonicalizePeerPlan(plan))
}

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
