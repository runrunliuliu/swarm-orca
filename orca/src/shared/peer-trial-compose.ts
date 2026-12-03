import type { PeerTrialPlan, PeerTrialPlanMember, PeerTrialResolved } from './peer-trial'
import { PEER_TRIAL_SCHEMA_VERSION } from './peer-trial'
import { peerTrialPlanSha256ForClient, sha256HexForClient } from './peer-trial-canonical'
import {
  isFutureInstant,
  type PeerLaunchProfile,
  type PeerLaunchProfileIssue
} from './peer-trial-launch-profile'

/**
 * Compose a `peer-trial-v1` launch from a host profile plus the four choices a human makes
 * (`peers`, `board.enabled`, `limits.maxWorkers`, the per-Worker time limit).
 *
 * Everything else is copied from the profile, so a launch cannot acquire a budget, a deadline, a
 * grant or an evaluator that the profile did not already carry. The rules below mirror what the
 * bridge and the Runner refuse (`peer-plan.ts`, `swarm/peer_swarm/plan.py`); when they disagree the
 * native refusal wins, because it happens before any effect. Composition only exists so the confirm
 * surface can show the resolved trial *before* a launch is submitted.
 */

export type PeerTrialSelection = {
  /** 1..profile.peers.max */
  peers: number
  boardEnabled: boolean
  /** Trial-wide concurrency cap; `null` while the field is empty or unparsable. */
  maxWorkers: number | null
  /** Per-Worker execution allowance in minutes; `null` while the field is empty or unparsable. */
  durationMinutes: number | null
}

export type PeerTrialCounts = PeerTrialResolved & {
  /** Controllers are a separate, non-LLM capacity: they are not Worker slots. */
  controllers: number
  grants: number
}

export type PeerTrialComposition = {
  plan: PeerTrialPlan
  planSha256: string
  /** Deterministic over the request body: a repeated click is the same request, not a new trial. */
  idempotencyKey: string
  summary: {
    counts: PeerTrialCounts
    trialId: string
    deadlineAt: string
    workerDurationMs: number
    /** Label of the configured evaluator, or `null` when the profile approved none. */
    evaluatorLabel: string | null
    /** The notes the confirm surface must show; none of them is a permission. */
    notes: string[]
  }
}

export type PeerTrialComposeResult =
  | { ok: true; composition: PeerTrialComposition }
  | { ok: false; issues: PeerLaunchProfileIssue[] }

const MAX_MEMBER_ORDER = 63

/**
 * Board ON is one Run shared by a team, so the team must fit at once; Board OFF schedules
 * independent peers in waves, so its cap may be smaller than the population.
 */
export function peerTrialSelectionIssues(
  profile: PeerLaunchProfile,
  selection: PeerTrialSelection,
  nowMs = Date.now()
): PeerLaunchProfileIssue[] {
  const issues: PeerLaunchProfileIssue[] = []
  const fail = (field: string, message: string): void => {
    issues.push({ field, message })
  }
  const { peers, boardEnabled, maxWorkers, durationMinutes } = selection
  if (!Number.isInteger(peers) || peers < 1 || peers > profile.peers.max) {
    fail('peers', `Peers must be an integer from 1 to ${profile.peers.max} (this profile's bound).`)
    return issues
  }
  if (boardEnabled) {
    if (!profile.peers.teamGrantRef) {
      fail(
        'board',
        'This profile has no team grant, so it can only launch independent (Board OFF) peers.'
      )
    }
  } else if (profile.peers.independentGrants.length < peers) {
    fail(
      'peers',
      `Board OFF needs one approved grant per peer and this profile carries ` +
        `${profile.peers.independentGrants.length}; lower the population or extend the profile.`
    )
  }
  if (maxWorkers === null || !Number.isInteger(maxWorkers) || maxWorkers < 1) {
    fail('maxWorkers', 'max_workers must be a positive whole number.')
  } else if (maxWorkers > peers) {
    // The bridge refuses `maxWorkers > members.length`; each member is one planned peer.
    fail('maxWorkers', `max_workers may not exceed the ${peers} planned peer(s).`)
  } else if (boardEnabled && maxWorkers !== peers) {
    fail(
      'maxWorkers',
      `A Board ON team of ${peers} is admitted as a whole, so max_workers must be exactly ${peers}.`
    )
  }
  if (durationMinutes === null || !Number.isInteger(durationMinutes) || durationMinutes < 1) {
    fail('durationMinutes', 'The time limit must be a positive whole number of minutes.')
  } else {
    const durationMs = durationMinutes * 60_000
    if (durationMs > profile.plan.maxWorkerDurationMs) {
      fail(
        'durationMinutes',
        `The time limit may not exceed ${Math.floor(profile.plan.maxWorkerDurationMs / 60_000)} minutes.`
      )
    }
    if (!isFutureInstant(profile.plan.limits.trialDeadlineAt, nowMs)) {
      fail(
        'profile',
        `The profile's absolute trial deadline (${profile.plan.limits.trialDeadlineAt}) is not in ` +
          'the future; a trial launched past it cannot run.'
      )
    }
  }
  return issues
}

export function composePeerTrial(args: {
  profile: PeerLaunchProfile
  selection: PeerTrialSelection
  nowMs?: number
}): PeerTrialComposeResult {
  const { profile, selection } = args
  const issues = peerTrialSelectionIssues(profile, selection, args.nowMs ?? Date.now())
  if (issues.length > 0) {
    return { ok: false, issues }
  }
  const members = buildMembers(profile, selection)
  const plan: PeerTrialPlan = {
    schemaVersion: PEER_TRIAL_SCHEMA_VERSION,
    trialId: trialIdFor(profile, selection),
    task: profile.plan.task,
    runtime: profile.plan.runtime,
    baseline: profile.plan.baseline,
    members,
    limits: {
      ...profile.plan.limits,
      maxWorkers: selection.maxWorkers as number,
      perWorkerDurationMs: (selection.durationMinutes as number) * 60_000
    },
    budget: profile.plan.budget,
    board: { enabled: selection.boardEnabled },
    evaluator: profile.plan.evaluator,
    selection: profile.plan.selection
  }
  const planSha256 = peerTrialPlanSha256ForClient(plan)
  return {
    ok: true,
    composition: {
      plan,
      planSha256,
      idempotencyKey: peerTrialIdempotencyKey(
        planSha256,
        profile.launch.workingDir,
        profile.launch.archiveDir
      ),
      summary: {
        counts: peerTrialCounts(plan),
        trialId: plan.trialId,
        deadlineAt: plan.limits.trialDeadlineAt,
        workerDurationMs: plan.limits.perWorkerDurationMs,
        evaluatorLabel: plan.evaluator ? plan.evaluator.adapter : null,
        notes: compositionNotes(profile, plan)
      }
    }
  }
}

function buildMembers(
  profile: PeerLaunchProfile,
  selection: PeerTrialSelection
): PeerTrialPlanMember[] {
  if (selection.boardEnabled) {
    const grantRef = profile.peers.teamGrantRef
    if (!grantRef) {
      // Unreachable after `peerTrialSelectionIssues`; refuse rather than invent a grant here.
      throw new Error('composePeerTrial called without a team grant for a Board ON trial')
    }
    return Array.from({ length: selection.peers }, (_unused, index) => ({
      memberId: `peer-${index + 1}`,
      group: 'team',
      order: index,
      grantRef
    }))
  }
  // Board OFF: one group per peer is the only shape the Runner accepts, because Board OFF means
  // one Run per independent peer rather than a shared Run with sharing switched off.
  return profile.peers.independentGrants.slice(0, selection.peers).map((entry) => ({
    memberId: entry.memberId,
    group: entry.memberId,
    order: 0,
    grantRef: entry.grantRef
  }))
}

function trialIdFor(profile: PeerLaunchProfile, selection: PeerTrialSelection): string {
  const shape = selection.boardEnabled ? 'team' : 'ind'
  const id = `${profile.plan.trialIdPrefix}-${shape}${selection.peers}-w${selection.maxWorkers}`
  // The plan bound is 128 characters; the profile prefix is already bounded at 64.
  return id.length <= 128 ? id : id.slice(0, 128)
}

/** Counts as the bridge resolves them (`resolvePeerTrial`), plus the controller and grant scopes. */
export function peerTrialCounts(plan: PeerTrialPlan): PeerTrialCounts {
  const groups = new Set(plan.members.map((member) => member.group))
  const grants = new Set(
    plan.members.map((member) => `${member.grantRef.path}#${member.grantRef.sha256}`)
  )
  return {
    peers: plan.members.length,
    runs: groups.size,
    worktrees: plan.members.length,
    workerLimit: plan.limits.maxWorkers,
    controllerLimit: plan.limits.controllerLimit,
    controllerCapacity: Math.min(plan.limits.controllerLimit, groups.size),
    controllers: Math.min(plan.limits.controllerLimit, groups.size),
    grants: grants.size
  }
}

/**
 * The same key for the same request: M0 §8.1 binds idempotency to the plan hash, so a double click
 * (or a retry after a lost response) replays one launch instead of starting a second population.
 */
export function peerTrialIdempotencyKey(
  planSha256: string,
  workingDir: string,
  archiveDir: string
): string {
  return `peer-${sha256HexForClient(`${planSha256}\n${workingDir}\n${archiveDir}`)}`
}

function compositionNotes(profile: PeerLaunchProfile, plan: PeerTrialPlan): string[] {
  const notes: string[] = []
  notes.push(
    plan.board.enabled
      ? 'Board ON: one team Run, one grant, one controller; the team is admitted as a whole.'
      : `Board OFF: ${plan.members.length} independent runs; at most ` +
          `${Math.min(plan.limits.controllerLimit, plan.members.length)} controllers exist at once.`
  )
  notes.push(
    `max_workers=${plan.limits.maxWorkers} counts every agent this trial starts, across all of its Runs.`
  )
  notes.push(
    `The absolute trial deadline is ${plan.limits.trialDeadlineAt}; a shorter Worker allowance ` +
      'does not move it and a longer one is cut off by it.'
  )
  notes.push(
    `Your choices are a form default, not a cost authorization. Budget and deadline come from the ` +
      `profile "${profile.profileId}".`
  )
  if (plan.selection.direction === 'maximize') {
    notes.push(
      'Candidate selection: higher is better, ties broken by earliest accepted submission.'
    )
  } else {
    notes.push('Candidate selection: lower is better, ties broken by earliest accepted submission.')
  }
  return notes
}

/** The plan `order` bound is 0..63; exported so a profile with too many independents fails early. */
export const PEER_TRIAL_MAX_MEMBERS = MAX_MEMBER_ORDER + 1
