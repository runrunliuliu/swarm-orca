import type { RpcContext } from '../../../core'
import { OrchestrationError } from '../../../../orchestration/orchestration-error'
import { PEER_TRIAL_ERROR_CODES as CODES } from '../../../../../../shared/orchestration-peer-codes'
import {
  PEER_TRIAL_SCHEMA_VERSION,
  type PeerTrialLaunchReceipt,
  type PeerTrialLaunchResult
} from '../../../../../../shared/peer-trial'
import {
  PEER_LAUNCH_KEYS,
  PeerLaunchParams
} from '../../../../../../shared/rpc-contract/orchestration-peer-params'
import type { PeerTrialLaunchRecord } from '../../../../orchestration/db/peer-trial-store'
import { assertPeerEnvelope, parsePeerBody, peerRefusal } from './peer-refusal'
import {
  assertPeerTrialPlanHash,
  assertPeerTrialPlanSchemaVersion,
  readPeerTrialPlan,
  resolvePeerDirectories,
  resolvePeerTrial
} from './peer-plan'
import { resolvePeerSchedulerPolicy } from './peer-policy'
import { assertPeerControllerRoleAvailable, type PeerBridgeSeams } from './peer-runtime-support'
import {
  ensurePeerTrialStateDir,
  launchPeerScheduler,
  writePeerTrialPlanFile
} from './peer-supervisor'

/**
 * `orchestration.peerLaunch` (M0 §8.1): validate everything, record the launch, then start the
 * supervised scheduler. The whole validation set runs before the first effect, so a refusal never
 * leaves a worktree, a terminal or a plan file behind.
 */
export async function runPeerLaunch(
  params: unknown,
  ctx: RpcContext,
  seams: PeerBridgeSeams = {}
): Promise<PeerTrialLaunchResult> {
  const envelope = assertPeerEnvelope(params, PEER_LAUNCH_KEYS)
  assertPeerControllerRoleAvailable()
  // Why before the body schema: an unsupported plan version is a negotiation refusal
  // (`peer_schema_unsupported`), not a malformed-plan refusal (`peer_plan_invalid`).
  assertPeerTrialPlanSchemaVersion(envelope.plan)
  const request = parsePeerBody(PeerLaunchParams, envelope, CODES.planInvalid, 'The launch request')
  // Why the hash comes before the semantic plan rules: a replay answers about the launch that
  // exists. A deadline that has since passed, or a working directory that has since been removed,
  // is host state now and cannot rewrite a launch this key already names.
  const planSha256 = assertPeerTrialPlanHash(request.plan, request.planSha256)
  const db = ctx.runtime.getOrchestrationDb()
  const existing = db.findPeerTrialLaunchByKey(request.idempotencyKey)
  if (existing) {
    return replayPeerLaunch(existing, planSha256, resolvePeerTrial(request.plan))
  }
  const plan = readPeerTrialPlan(request.plan, seams.now?.() ?? Date.now())
  const resolved = resolvePeerTrial(plan)
  const dirs = resolvePeerDirectories(request.workingDir, request.archiveDir)
  const active = db.findActivePeerTrialLaunchByPlan(planSha256, dirs.workingDir)
  if (active) {
    peerRefusal(
      CODES.launchExists,
      `Launch ${active.launchId} already covers this plan for ${dirs.workingDir} and has not been ` +
        'asked to stop. Stop it before launching the same plan again; a second population would be ' +
        'a different trial under one plan hash.',
      { launchId: active.launchId }
    )
  }
  // The policy is host state: resolve it before the durable record so a stale pin has no effect.
  const { policy, refs } = resolvePeerSchedulerPolicy(request.authorization.refs, seams.policy)

  const created = db.createPeerTrialLaunch({
    idempotencyKey: request.idempotencyKey,
    planSha256,
    plan,
    workingDir: dirs.workingDir,
    archiveDir: dirs.archiveDir,
    authorizationRefs: refs
  })
  if (!created.created) {
    return replayPeerLaunch(created.record, planSha256, resolved)
  }
  const record = created.record
  // From here the process may exist even if this call never returns.
  ctx.markMutationEffectPossible?.()
  try {
    const stateDir = ensurePeerTrialStateDir(dirs.workingDir)
    const planPath = writePeerTrialPlanFile(stateDir, plan)
    const start = launchPeerScheduler({
      launchId: record.launchId,
      workingDir: dirs.workingDir,
      planPath,
      planSha256,
      archiveRoot: dirs.archiveDir,
      policy,
      seams: seams.supervisor
    })
    const accepted = db.markPeerTrialLaunchAccepted(record.launchId, {
      stateDir: start.stateDir,
      schedulerArgv: start.schedulerArgv,
      supervision: start.supervision,
      startedAt: start.startedAt
    })
    return launchResult(accepted, resolved, true)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    db.markPeerTrialLaunchFailed(record.launchId, reason)
    if (error instanceof OrchestrationError) {
      throw error
    }
    peerRefusal(
      CODES.capabilityMissing,
      'The supervised scheduler could not be started, so this launch has no trial behind it. ' +
        'Replaying the same idempotency key reports that recorded failure instead of starting one.',
      { launchId: record.launchId, reason: 'peer_scheduler_spawn_failed' }
    )
  }
}

function replayPeerLaunch(
  record: PeerTrialLaunchRecord,
  planSha256: string,
  resolved: ReturnType<typeof resolvePeerTrial>
): PeerTrialLaunchResult {
  if (record.planSha256 !== planSha256) {
    peerRefusal(
      CODES.planHashMismatch,
      `Idempotency key "${record.idempotencyKey}" already names launch ${record.launchId} for a ` +
        'different plan. A key names one plan; use a new key for a changed plan.',
      {
        launchId: record.launchId,
        recordedPlanSha256: record.planSha256,
        submittedPlanSha256: planSha256
      }
    )
  }
  if (record.state === 'launching') {
    peerRefusal(
      CODES.launchExists,
      `Launch ${record.launchId} for this key is still being started; read peerStatus in a moment ` +
        'instead of launching it a second time.',
      { launchId: record.launchId, state: record.state }
    )
  }
  return launchResult(record, resolved, false)
}

function launchResult(
  record: PeerTrialLaunchRecord,
  resolved: ReturnType<typeof resolvePeerTrial>,
  effectsApplied: boolean
): PeerTrialLaunchResult {
  const receipt: PeerTrialLaunchReceipt = {
    schemaVersion: PEER_TRIAL_SCHEMA_VERSION,
    launchId: record.launchId,
    planSha256: record.planSha256,
    recordedAt: record.createdAt,
    authorization: { refs: record.authorizationRefs },
    // Only the class of supervision: the pid and the scheduler's argv path list stay host-side.
    supervision: { kind: record.supervision?.kind ?? 'none' }
  }
  return {
    schemaVersion: PEER_TRIAL_SCHEMA_VERSION,
    launchId: record.launchId,
    state: record.state === 'launch_failed' ? 'launch_failed' : 'accepted',
    planSha256: record.planSha256,
    resolved,
    launchReceipt: receipt,
    effectsApplied
  }
}
