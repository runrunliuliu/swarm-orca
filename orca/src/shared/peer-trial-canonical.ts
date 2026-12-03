import { sha256 } from './sha256'

/**
 * The canonical form and hash of a `peer-trial-v1` plan, usable from the renderer.
 *
 * The bridge hashes the plan in the main process with `node:crypto`
 * (`peer-trial-plan-hash.ts`), and the composer must produce the exact same `planSha256` before it
 * submits — otherwise every launch is refused as `peer_plan_hash_mismatch`. So canonicalization
 * lives here (no Node built-ins) and both sides read one rule; only the digest implementation
 * differs (Web-safe `shared/sha256.ts` vs `node:crypto`), and
 * `peer-trial-compose.test.ts` pins them to the same value.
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

/** sha256 hex over the canonical plan: key order is not identity, a value is. */
export function peerTrialPlanSha256ForClient(plan: unknown): string {
  return sha256HexForClient(peerTrialPlanCanonicalJson(plan))
}

export function sha256HexForClient(value: string): string {
  const digest = sha256(new TextEncoder().encode(value))
  let hex = ''
  for (const byte of digest) {
    hex += byte.toString(16).padStart(2, '0')
  }
  return hex
}
