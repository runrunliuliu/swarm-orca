import type { RpcContext } from '../../../core'
import { PEER_TRIAL_ERROR_CODES as CODES } from '../../../../../../shared/orchestration-peer-codes'
import {
  PEER_TRIAL_SCHEMA_VERSION,
  type PeerTrialListResult,
  type PeerTrialSummary
} from '../../../../../../shared/peer-trial'
import {
  PEER_LIST_KEYS,
  PeerListParams
} from '../../../../../../shared/rpc-contract/orchestration-peer-params'
import type { PeerTrialLaunchRecord } from '../../../../orchestration/db/peer-trial-store'
import { assertPeerEnvelope, parsePeerBody } from './peer-refusal'
import { resolvePeerTrial } from './peer-plan'

/**
 * `orchestration.peerList` (read-only): the launches this host recorded, newest first.
 *
 * Why the bridge and not a renderer-local list: a launch started from the CLI, or from another
 * client paired to the same host, is a host fact. Reading it back here is what lets the Runs view
 * show that trial without a local receipt to point at.
 *
 * The summary deliberately carries no working directory, archive directory, state directory,
 * scheduler argv or authorization ref — those are host-private, and this verb is a catalogue. Live
 * trial state is still `peerStatus`'s projection; `state` here is only the launch record.
 */
export async function runPeerList(
  params: unknown,
  ctx: RpcContext
): Promise<PeerTrialListResult> {
  const envelope = assertPeerEnvelope(params, PEER_LIST_KEYS)
  const request = parsePeerBody(
    PeerListParams,
    envelope,
    CODES.schemaUnsupported,
    'The list request'
  )
  const page = ctx.runtime.getOrchestrationDb().listPeerTrialLaunches(request)
  return {
    schemaVersion: PEER_TRIAL_SCHEMA_VERSION,
    launches: page.records.map(peerTrialSummary),
    nextCursor: page.nextCursor
  }
}

function peerTrialSummary(record: PeerTrialLaunchRecord): PeerTrialSummary {
  return {
    launchId: record.launchId,
    planSha256: record.planSha256,
    trialId: record.plan.trialId,
    state: record.state,
    // Re-derived from the stored plan: it was validated and hashed at launch, so this is the same
    // answer `peerStatus` reports, without reading a scheduler or a journal.
    counts: resolvePeerTrial(record.plan),
    boardEnabled: record.plan.board.enabled,
    evaluator: record.plan.evaluator?.adapter ?? null,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt
  }
}
