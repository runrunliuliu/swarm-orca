/**
 * The structured form of a user's Swarm Coordinator launch terms.
 *
 * Why this exists next to `swarmLaunchTerms` (the older one-line free text): the free text
 * asked every user to remember the shape of a budget, a deadline, a writable root and five
 * permission answers. This module turns that into fields the form can validate, while the
 * brief still receives the same kind of plain sentence it always did — the Run/grant protocol
 * is untouched on purpose.
 *
 * What these fields are *not*:
 * - `spend` and `writableRoots` in a start grant are declaration/audit fields
 *   (`swarm/start_grant.py`), not a budget interceptor or a filesystem sandbox. Saving a form
 *   here does not add server-side enforcement, so nothing in the copy may claim it does.
 * - `max_workers` is deliberately absent: the composer's field is the single effective value
 *   for one Run, and a second editable copy would be two answers to one question.
 * - the persisted settings field is renderer-writable only (omitted from the SettingsUpdate RPC
 *   schema for the same reason as `swarmLaunchTerms`): a worker must not be able to grant itself
 *   merge/deploy permission through `orca settings update`.
 *
 * The module is pure (no React, no i18n, no DOM) so the settings form, the composer summary and
 * the launch brief all derive from one function instead of keeping three copies in sync.
 */

import { parseSwarmTermDeadline } from './swarm-launch-term-format'
import { serializeSwarmLaunchTerms } from './swarm-launch-terms-serialize'

/**
 * The two upper bounds and the persisted-shape version.
 *
 * Why here and not in their own module: they were split out only to break an import cycle that the
 * `parseUsdAmountInput` helper created, and that helper had no caller. With it gone, the model owns
 * its own constants and `format` no longer imports a value from here.
 */

/** A typo, not a Run budget. The number matches the `max_workers` field so both are easy to recall. */
export const MAX_SWARM_TERM_USD = 1_000_000

/** Attempts per Task: 1 is a legitimate value ("no retry"), 0 is not. */
export const MAX_SWARM_TERM_ATTEMPTS = 1000

/** Bumped only when the persisted shape changes; a mismatch reads as "no structured terms". */
export const SWARM_LAUNCH_TERMS_VERSION = 1 as const

/** Three answers, not two: "not confirmed" is its own state and is never read as "no". */
export type SwarmTermGrant = 'unset' | 'forbid' | 'allow'

export type SwarmTermBudget =
  | { mode: 'unset' }
  | { mode: 'unlimited' }
  | { mode: 'usd'; usd: number }

export type SwarmLaunchTermsWritableRoots = {
  /** The development worktree the Run may write into. Absolute path on the executing host. */
  devWorktree: string
  /** Where reports and evidence must land, resolved independently of the working directory. */
  evidenceArchive: string
  /** Ledger/accounting directory, when it is not the archive. */
  ledger: string
  /** Any further roots the user grants; each one is an absolute host path. */
  extra: string[]
}

export type SwarmLaunchTermsPermissions = {
  /** Delivery only: commit/push the branch, no integration request. */
  deliver: SwarmTermGrant
  openPullRequest: SwarmTermGrant
  merge: SwarmTermGrant
  /** Required when `merge` is allowed; an empty target branch makes the grant unusable. */
  mergeTargetBranch: string
  publishControlPlane: SwarmTermGrant
  switchControlPlanePointer: SwarmTermGrant
  restartService: SwarmTermGrant
  startIsolatedDevRuntime: SwarmTermGrant
  /** Contrast operations on a production runtime (closing terminals, etc). Scope stays per task. */
  productionRuntimeContrast: SwarmTermGrant
}

export type SwarmLaunchTerms = {
  version: 1
  budget: SwarmTermBudget
  /**
   * ISO 8601 with an explicit offset (`2026-12-01T18:00+08:00`) or an empty string.
   * The offset is required: a bare wall-clock time is exactly what gets misread when the
   * editing client and the executing host sit in different zones.
   */
  deadline: string
  /** Attempts per Task, counting the first attempt. `null` means not confirmed. */
  attemptsPerTask: number | null
  writableRoots: SwarmLaunchTermsWritableRoots
  permissions: SwarmLaunchTermsPermissions
  /** Free prose that adds to the fields above. It never overrides them, and never grants by itself. */
  supplement: string
}

export function createEmptySwarmLaunchTerms(supplement = ''): SwarmLaunchTerms {
  return {
    version: SWARM_LAUNCH_TERMS_VERSION,
    budget: { mode: 'unset' },
    deadline: '',
    attemptsPerTask: null,
    writableRoots: { devWorktree: '', evidenceArchive: '', ledger: '', extra: [] },
    permissions: {
      deliver: 'unset',
      openPullRequest: 'unset',
      merge: 'unset',
      mergeTargetBranch: '',
      publishControlPlane: 'unset',
      switchControlPlanePointer: 'unset',
      restartService: 'unset',
      startIsolatedDevRuntime: 'unset',
      productionRuntimeContrast: 'unset'
    },
    supplement
  }
}

const GRANTS: readonly SwarmTermGrant[] = ['unset', 'forbid', 'allow']

function isGrant(value: unknown): value is SwarmTermGrant {
  return typeof value === 'string' && (GRANTS as readonly string[]).includes(value)
}

function readString(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function readBudget(value: unknown): SwarmTermBudget {
  if (!value || typeof value !== 'object') {
    return { mode: 'unset' }
  }
  const mode = (value as { mode?: unknown }).mode
  if (mode === 'unlimited') {
    return { mode: 'unlimited' }
  }
  if (mode === 'usd') {
    const usd = (value as { usd?: unknown }).usd
    return typeof usd === 'number' && Number.isFinite(usd) && usd > 0
      ? { mode: 'usd', usd }
      : { mode: 'unset' }
  }
  return { mode: 'unset' }
}

/**
 * Read a persisted value back into the model.
 *
 * Anything malformed collapses to "not given" rather than to a grant: a hand-edited,
 * truncated or older profile must never be read as permission the user did not state.
 * `null` (rather than an empty object) tells callers "no structured terms exist" so they can
 * fall back to the legacy free text byte-for-byte.
 */
export function normalizeSwarmLaunchTerms(value: unknown): SwarmLaunchTerms | null {
  if (!value || typeof value !== 'object') {
    return null
  }
  const record = value as Record<string, unknown>
  // Why the version check: an array, a random object or a shape from a future version must read
  // as "no structured terms" and fall back to the legacy text, not normalize into an empty (and
  // therefore comparatively permissive) set of fields.
  if (record.version !== SWARM_LAUNCH_TERMS_VERSION) {
    return null
  }
  const base = createEmptySwarmLaunchTerms(readString(record.supplement))
  const roots = (record.writableRoots ?? {}) as Record<string, unknown>
  const permissions = (record.permissions ?? {}) as Record<string, unknown>
  const extra = Array.isArray(roots.extra)
    ? roots.extra.filter((entry): entry is string => typeof entry === 'string')
    : []
  const attempts = record.attemptsPerTask
  const deadline = readString(record.deadline)
  return {
    ...base,
    budget: readBudget(record.budget),
    deadline: parseSwarmTermDeadline(deadline) ? deadline : '',
    attemptsPerTask:
      typeof attempts === 'number' &&
      Number.isSafeInteger(attempts) &&
      attempts >= 1 &&
      attempts <= MAX_SWARM_TERM_ATTEMPTS
        ? attempts
        : null,
    writableRoots: {
      devWorktree: readString(roots.devWorktree),
      evidenceArchive: readString(roots.evidenceArchive),
      ledger: readString(roots.ledger),
      extra
    },
    permissions: {
      deliver: isGrant(permissions.deliver) ? permissions.deliver : 'unset',
      openPullRequest: isGrant(permissions.openPullRequest) ? permissions.openPullRequest : 'unset',
      merge: isGrant(permissions.merge) ? permissions.merge : 'unset',
      mergeTargetBranch: readString(permissions.mergeTargetBranch),
      publishControlPlane: isGrant(permissions.publishControlPlane)
        ? permissions.publishControlPlane
        : 'unset',
      switchControlPlanePointer: isGrant(permissions.switchControlPlanePointer)
        ? permissions.switchControlPlanePointer
        : 'unset',
      restartService: isGrant(permissions.restartService) ? permissions.restartService : 'unset',
      startIsolatedDevRuntime: isGrant(permissions.startIsolatedDevRuntime)
        ? permissions.startIsolatedDevRuntime
        : 'unset',
      productionRuntimeContrast: isGrant(permissions.productionRuntimeContrast)
        ? permissions.productionRuntimeContrast
        : 'unset'
    }
  }
}

/**
 * The authorization text a launch may carry, from whatever the profile holds.
 *
 * Precedence is fixed and one-directional: a structured value, when present, is authoritative; the
 * legacy free text is used only when no structured value exists, so an older profile keeps exactly
 * the brief it produced before this form existed. Nothing is inferred from the legacy text — a
 * sentence like "budget 40" is carried through as prose, never parsed into fields.
 */
export function resolveSwarmLaunchAuthorizationTerms(
  settings: { swarmLaunchTermsStructured?: unknown; swarmLaunchTerms?: unknown } | null | undefined
): string {
  const structured = normalizeSwarmLaunchTerms(settings?.swarmLaunchTermsStructured)
  if (structured) {
    return serializeSwarmLaunchTerms(structured).trim()
  }
  return typeof settings?.swarmLaunchTerms === 'string' ? settings.swarmLaunchTerms.trim() : ''
}

/**
 * The settings patch a save writes.
 *
 * `swarmLaunchTerms` is cleared only after its text has been carried into the supplement verbatim:
 * two live sources of authorization would make "which one wins" a document to read instead of a
 * field to look at. Any other legacy text is left untouched, so nothing the user wrote disappears
 * without an explicit action.
 */
export function planSwarmLaunchTermsSettingsPatch(
  terms: SwarmLaunchTerms,
  current: { legacyText?: string } = {}
): { swarmLaunchTermsStructured: SwarmLaunchTerms; swarmLaunchTerms?: string } {
  const legacy = (current.legacyText ?? '').trim()
  const patch: { swarmLaunchTermsStructured: SwarmLaunchTerms; swarmLaunchTerms?: string } = {
    swarmLaunchTermsStructured: terms
  }
  if (legacy && legacy === terms.supplement.trim()) {
    patch.swarmLaunchTerms = ''
  }
  return patch
}

// Re-exported so callers have one import for the model, its validation, and its rendering; the
// implementations sit in smaller modules that the max-lines budget keeps readable.
export {
  formatSwarmTermDeadline,
  isAbsoluteExecutionPath,
  parseSwarmTermDeadline,
  toPickerValue,
  withDeviceOffset
} from './swarm-launch-term-format'
export { serializeSwarmLaunchTerms } from './swarm-launch-terms-serialize'
export {
  findSwarmLaunchTermsConflicts,
  validateSwarmLaunchTerms,
  type SwarmLaunchTermsField,
  type SwarmLaunchTermsIssue,
  type SwarmLaunchTermsIssueCode
} from './swarm-launch-term-validation'
