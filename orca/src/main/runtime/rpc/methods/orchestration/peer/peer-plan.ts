import { existsSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, resolve, sep } from 'node:path'
import { PEER_TRIAL_ERROR_CODES as CODES } from '../../../../../../shared/orchestration-peer-codes'
import { PeerTrialPlanSchema } from '../../../../../../shared/rpc-contract/orchestration-peer-params'
import {
  peerTrialPlanSha256,
  peerTrialPromptSha256
} from '../../../../../../shared/peer-trial-plan-hash'
import {
  PEER_TRIAL_PLAN_V2_SCHEMA_VERSION,
  PEER_TRIAL_SCHEMA_VERSION,
  type PeerTrialPlan,
  type PeerTrialResolved
} from '../../../../../../shared/peer-trial'
import { parsePeerBody, peerRefusal } from './peer-refusal'

const PEER_TRIAL_PLAN_SCHEMA_VERSIONS = [
  PEER_TRIAL_SCHEMA_VERSION,
  PEER_TRIAL_PLAN_V2_SCHEMA_VERSION
] as const

/**
 * A plan that names a version this bridge does not speak is `peer_schema_unsupported`, checked
 * before the closed body schema so a v3 plan is not misreported as a malformed v1/v2 body.
 */
export function assertPeerTrialPlanSchemaVersion(raw: unknown): void {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return
  }
  const version = (raw as { schemaVersion?: unknown }).schemaVersion
  if (version === undefined) {
    return
  }
  if (
    version !== PEER_TRIAL_SCHEMA_VERSION &&
    version !== PEER_TRIAL_PLAN_V2_SCHEMA_VERSION
  ) {
    peerRefusal(
      CODES.schemaUnsupported,
      `This bridge speaks trial plan schemaVersion ${PEER_TRIAL_PLAN_SCHEMA_VERSIONS.join(' or ')}; ` +
        `the plan named ${typeof version === 'string' ? `"${version}"` : String(version)}.`,
      { received: version, supported: [...PEER_TRIAL_PLAN_SCHEMA_VERSIONS] }
    )
  }
}

/**
 * Everything the bridge enforces about a plan before it can have any effect: the closed schema, the
 * prompt hash, the member identity, the deadline still being in the future, and the two directories
 * being two. M0 §8.3 requires the whole set to fail *before* a worktree or terminal exists.
 */
export function readPeerTrialPlan(raw: unknown, nowMs = Date.now()): PeerTrialPlan {
  assertPeerTrialPlanSchemaVersion(raw)
  const plan = parsePeerBody(PeerTrialPlanSchema, raw, CODES.planInvalid, 'The trial plan')
  if (peerTrialPromptSha256(plan.task.prompt) !== plan.task.promptSha256) {
    peerRefusal(
      CODES.planInvalid,
      'plan.task.promptSha256 does not name plan.task.prompt; the plan pins the raw task by hash ' +
        'so a rewrite after launch is detectable.',
      { field: 'task.promptSha256' }
    )
  }
  const memberIds = new Set<string>()
  const seats = new Set<string>()
  for (const member of plan.members) {
    if (memberIds.has(member.memberId)) {
      peerRefusal(CODES.planInvalid, `Duplicate member id "${member.memberId}".`, {
        field: 'members',
        memberId: member.memberId
      })
    }
    memberIds.add(member.memberId)
    const seat = `${member.group}#${member.order}`
    if (seats.has(seat)) {
      peerRefusal(CODES.planInvalid, `Duplicate member seat "${seat}".`, {
        field: 'members',
        memberId: member.memberId
      })
    }
    seats.add(seat)
  }
  if (plan.limits.maxWorkers > plan.members.length) {
    peerRefusal(
      CODES.planInvalid,
      `limits.maxWorkers (${plan.limits.maxWorkers}) exceeds the ${plan.members.length} planned ` +
        'member(s); the bridge will not invent peers to fill a slot.',
      { field: 'limits.maxWorkers' }
    )
  }
  if (new Date(plan.limits.trialDeadlineAt).getTime() <= nowMs) {
    peerRefusal(
      CODES.planInvalid,
      `limits.trialDeadlineAt (${plan.limits.trialDeadlineAt}) is not in the future; a trial ` +
        'launched past its deadline cannot run.',
      { field: 'limits.trialDeadlineAt' }
    )
  }
  if (
    plan.schemaVersion === PEER_TRIAL_PLAN_V2_SCHEMA_VERSION &&
    plan.lifecycle.mode === 'rolling_generation' &&
    !plan.board.enabled
  ) {
    peerRefusal(
      CODES.planInvalid,
      'lifecycle.mode "rolling_generation" requires board.enabled; rolling membership is a ' +
        'Board-coordinated trial, not a Board-off one.',
      { field: 'board.enabled' }
    )
  }
  return plan
}

/** The hash is over the canonical plan, so key order is not part of the plan's identity. */
export function assertPeerTrialPlanHash(plan: PeerTrialPlan, submitted: string): string {
  const computed = peerTrialPlanSha256(plan)
  if (computed !== submitted) {
    peerRefusal(
      CODES.planHashMismatch,
      'planSha256 does not name the submitted plan. Recompute it over the canonical plan — the ' +
        'same JSON with a different key order is the same plan, another value is another plan.',
      { computed, submitted }
    )
  }
  return computed
}

export function resolvePeerTrial(plan: PeerTrialPlan): PeerTrialResolved {
  const groups = new Set(plan.members.map((member) => member.group))
  return {
    peers: plan.members.length,
    runs: groups.size,
    worktrees: plan.members.length,
    workerLimit: plan.limits.maxWorkers,
    controllerLimit: plan.limits.controllerLimit,
    controllerCapacity: Math.min(plan.limits.controllerLimit, groups.size)
  }
}

/**
 * Working and archive directories are two different facts on the host: the trial writes into the
 * first and the evidence must survive the second. A relative path, a missing working directory, or
 * one directory nested in the other is refused before anything is written.
 */
export function resolvePeerDirectories(
  workingDir: string,
  archiveDir: string
): { workingDir: string; archiveDir: string } {
  for (const [field, value] of [
    ['workingDir', workingDir],
    ['archiveDir', archiveDir]
  ] as const) {
    if (!isAbsolute(value)) {
      peerRefusal(CODES.planInvalid, `${field} must be absolute on the execution host.`, { field })
    }
  }
  const working = resolveRealPath(workingDir)
  if (!existsSync(working) || !statSync(working).isDirectory()) {
    peerRefusal(CODES.planInvalid, 'workingDir does not exist or is not a directory.', {
      field: 'workingDir',
      path: working
    })
  }
  const archive = resolveRealPath(archiveDir)
  if (working === archive) {
    peerRefusal(CODES.planInvalid, 'workingDir and archiveDir must be different directories.', {
      fields: ['workingDir', 'archiveDir']
    })
  }
  if (isNested(working, archive) || isNested(archive, working)) {
    peerRefusal(
      CODES.planInvalid,
      'Neither directory may contain the other: the working directory is thrown away with a host, ' +
        'and the archive is what must outlive it.',
      { workingDir: working, archiveDir: archive }
    )
  }
  return { workingDir: working, archiveDir: archive }
}

/** `readlink -f` semantics for a path that may not exist yet. */
function resolveRealPath(value: string): string {
  const absolute = resolve(value)
  let probe = absolute
  const suffix: string[] = []
  while (!existsSync(probe)) {
    const parent = resolve(probe, '..')
    if (parent === probe) {
      return absolute
    }
    suffix.unshift(probe.slice(parent.length).replace(/^[/\\]+/, ''))
    probe = parent
  }
  try {
    return resolve(realpathSync(probe), ...suffix)
  } catch {
    return absolute
  }
}

function isNested(parent: string, child: string): boolean {
  const prefix = parent.endsWith(sep) ? parent : `${parent}${sep}`
  return child.startsWith(prefix)
}
