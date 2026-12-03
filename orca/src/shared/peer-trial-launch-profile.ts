import type { PeerTrialPlan, PeerTrialRef } from './peer-trial'
import {
  isAbsolute,
  isPositiveInteger,
  isRecord,
  validatePlanSection,
  validateRef
} from './peer-trial-launch-profile-plan'

export { isFutureInstant } from './peer-trial-launch-profile-plan'

/**
 * `peer-trial-launch-profile-v1`: the execution host's launch profile for a Peer trial (D6, #141).
 *
 * M0 §8.2 freezes what the bridge accepts (`plan` + paths + pinned refs) and what it refuses to
 * accept (credentials, model keys, terminal handles). It does not say where a human's choices stop
 * and deployment policy starts. This document draws that line once, on the host:
 *
 * - **the profile** carries everything an operator must not type per launch — task prompt and its
 *   hash, runtime pin, baseline SHAs, approved grant references, budget, selection rule, the
 *   absolute trial deadline and the pinned authorization files;
 * - **the composer** only chooses `peers`, `board.enabled`, `limits.maxWorkers` and the per-Worker
 *   time limit, and the composition is a pure function of the two
 *   (`peer-trial-compose.ts`). Nothing is defaulted into a budget or a deadline here.
 *
 * It is intentionally *not* a new field on the frozen plan: the plan the bridge hashes stays exactly
 * `peer-trial-v1`, so composing a launch cannot change the run contract D4 already implements.
 *
 * The document is pasted into Settings on the execution host; every path inside it is validated
 * there by the bridge, which is the authority. It carries paths, not secrets: authorization files
 * are pinned by hash and the scheduler reads its own bearer, so this document never holds a token.
 */

export const PEER_LAUNCH_PROFILE_SCHEMA_VERSION = 1

/** The frozen parts of `peer-trial-v1` the composer may not edit. */
export type PeerLaunchProfilePlan = {
  /** Trial identity prefix; the composer appends the population shape, never a random id. */
  trialIdPrefix: string
  task: PeerTrialPlan['task']
  runtime: PeerTrialPlan['runtime']
  baseline: PeerTrialPlan['baseline']
  /** Every limit except the two a human chooses per launch (`maxWorkers`, `perWorkerDurationMs`). */
  limits: Pick<
    PeerTrialPlan['limits'],
    | 'controllerLimit'
    | 'launchSkewMs'
    | 'startupTimeoutMs'
    | 'trialDeadlineAt'
    | 'stopGraceMs'
    | 'evaluatorDrainMs'
  >
  budget: PeerTrialPlan['budget']
  evaluator: PeerTrialPlan['evaluator']
  selection: PeerTrialPlan['selection']
  /** Form default offered for the time limit; still a suggestion the user can lower or raise. */
  defaultWorkerDurationMs: number
  /** Hard ceiling for the time limit, so a typo cannot become an unapproved allowance. */
  maxWorkerDurationMs: number
}

export type PeerIndependentGrant = { memberId: string; grantRef: PeerTrialRef }

export type PeerLaunchProfile = {
  schemaVersion: typeof PEER_LAUNCH_PROFILE_SCHEMA_VERSION
  /** Stable, non-secret name shown in the confirm surface. */
  profileId: string
  plan: PeerLaunchProfilePlan
  peers: {
    /** Upper bound on the population the profile was approved for (1..32). */
    max: number
    /**
     * Board ON: one Run for the whole team, so one grant is approved for a team of up to `max`
     * peers. `null` means this profile may only launch Board-OFF trials.
     */
    teamGrantRef: PeerTrialRef | null
    /**
     * Board OFF: one group per independent peer, and each peer needs its own approved grant
     * (`start_grant_runs.grant_id` is a primary key: one grant → at most one Run).
     */
    independentGrants: PeerIndependentGrant[]
  }
  launch: {
    /** Absolute working directory on the execution host (`.peer-trial/` lives here). */
    workingDir: string
    /** A different directory: the evidence that must outlive the working directory. */
    archiveDir: string
    /** Pinned authorization files the bridge re-hashes before it starts the scheduler. */
    authorization: { refs: PeerTrialRef[] }
  }
}

export type PeerLaunchProfileIssue = {
  /** `profile` = the document is unreadable as a whole; otherwise the field that is wrong. */
  field: string
  message: string
}

export type PeerLaunchProfileParseResult =
  | { ok: true; profile: PeerLaunchProfile }
  | { ok: false; issues: PeerLaunchProfileIssue[] }

const MAX_PEERS = 32
const MAX_ISSUES = 24
const MAX_PAYLOAD = 120_000

/**
 * Parse the raw document. Unknown members are refused rather than stripped: a profile with a field
 * this build does not understand is a profile written for another version, and narrowing it
 * silently is exactly how an approval stops meaning what it says.
 */
export function parsePeerLaunchProfile(raw: unknown): PeerLaunchProfileParseResult {
  const issues: PeerLaunchProfileIssue[] = []
  const fail = (field: string, message: string): void => {
    if (issues.length < MAX_ISSUES) {
      issues.push({ field, message })
    }
  }
  if (!isRecord(raw)) {
    return {
      ok: false,
      issues: [{ field: 'profile', message: 'The profile is not a JSON object.' }]
    }
  }
  const text = JSON.stringify(raw)
  if (text.length > MAX_PAYLOAD) {
    return {
      ok: false,
      issues: [{ field: 'profile', message: 'The profile is larger than the 120 kB bound.' }]
    }
  }
  for (const key of Object.keys(raw)) {
    if (!['schemaVersion', 'profileId', 'plan', 'peers', 'launch'].includes(key)) {
      fail(key, `Unknown field "${key}": this build does not understand it, so it is not ignored.`)
    }
  }
  if (raw.schemaVersion !== PEER_LAUNCH_PROFILE_SCHEMA_VERSION) {
    fail('schemaVersion', `Expected schemaVersion ${PEER_LAUNCH_PROFILE_SCHEMA_VERSION}.`)
  }
  if (typeof raw.profileId !== 'string' || raw.profileId.trim().length === 0) {
    fail('profileId', 'A non-empty profileId is required.')
  }

  const plan = raw.plan
  if (!isRecord(plan)) {
    fail('plan', 'The plan section is missing.')
  } else {
    validatePlanSection(plan, fail)
  }

  const peers = raw.peers
  if (!isRecord(peers)) {
    fail('peers', 'The peers section is missing.')
  } else {
    if (!isPositiveInteger(peers.max, MAX_PEERS)) {
      fail('peers.max', `peers.max must be an integer from 1 to ${MAX_PEERS}.`)
    }
    if (peers.teamGrantRef !== null && !isRecord(peers.teamGrantRef)) {
      fail('peers.teamGrantRef', 'teamGrantRef must be an object or null.')
    } else if (isRecord(peers.teamGrantRef)) {
      validateRef(peers.teamGrantRef, 'peers.teamGrantRef', fail)
    }
    if (!Array.isArray(peers.independentGrants)) {
      fail('peers.independentGrants', 'independentGrants must be an array (empty is allowed).')
    } else {
      const seen = new Set<string>()
      peers.independentGrants.forEach((entry, index) => {
        const field = `peers.independentGrants[${index}]`
        if (!isRecord(entry)) {
          fail(field, 'Each independent grant must be an object.')
          return
        }
        const memberId = entry.memberId
        if (typeof memberId !== 'string' || !isMemberId(memberId)) {
          fail(`${field}.memberId`, 'A member id is a path-safe name (no separators, not . or ..).')
        } else if (seen.has(memberId)) {
          fail(`${field}.memberId`, `Duplicate member id "${memberId}".`)
        } else {
          seen.add(memberId)
        }
        if (!isRecord(entry.grantRef)) {
          fail(`${field}.grantRef`, 'grantRef must be an object.')
        } else {
          validateRef(entry.grantRef, `${field}.grantRef`, fail)
        }
      })
    }
  }

  const launch = raw.launch
  if (!isRecord(launch)) {
    fail('launch', 'The launch section is missing.')
  } else {
    for (const field of ['workingDir', 'archiveDir'] as const) {
      if (!isAbsolute(launch[field])) {
        fail(`launch.${field}`, `${field} must be an absolute path on the execution host.`)
      }
    }
    if (
      isAbsolute(launch.workingDir) &&
      isAbsolute(launch.archiveDir) &&
      normalizeDir(launch.workingDir) === normalizeDir(launch.archiveDir)
    ) {
      fail('launch.archiveDir', 'workingDir and archiveDir must be different directories.')
    }
    const authorization = launch.authorization
    if (!isRecord(authorization) || !Array.isArray(authorization.refs)) {
      fail('launch.authorization.refs', 'authorization.refs must be an array of pinned files.')
    } else if (authorization.refs.length === 0 || authorization.refs.length > 16) {
      fail(
        'launch.authorization.refs',
        'authorization.refs must pin between 1 and 16 files (the bridge refuses more).'
      )
    } else {
      authorization.refs.forEach((ref, index) => {
        if (!isRecord(ref)) {
          fail(`launch.authorization.refs[${index}]`, 'Each pinned file is an object.')
          return
        }
        validateRef(ref, `launch.authorization.refs[${index}]`, fail)
      })
    }
  }

  if (issues.length > 0) {
    return { ok: false, issues }
  }
  const profile = raw as unknown as PeerLaunchProfile
  if (!profile.peers.teamGrantRef && profile.peers.independentGrants.length === 0) {
    return {
      ok: false,
      issues: [
        {
          field: 'peers',
          message:
            'Neither teamGrantRef nor independentGrants is set, so no population can be approved.'
        }
      ]
    }
  }
  return { ok: true, profile }
}

function normalizeDir(value: string): string {
  const trimmed = value.replace(/\/+$/, '')
  return trimmed.length === 0 ? '/' : trimmed
}

function isMemberId(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= 128 &&
    value !== '.' &&
    value !== '..' &&
    !value.includes('/') &&
    !value.includes('\\') &&
    !value.includes('\0')
  )
}
