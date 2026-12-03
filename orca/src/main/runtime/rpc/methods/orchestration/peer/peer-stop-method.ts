import type { RpcContext } from '../../../core'
import { PEER_TRIAL_ERROR_CODES as CODES } from '../../../../../../shared/orchestration-peer-codes'
import {
  PEER_TRIAL_SCHEMA_VERSION,
  type PeerTrialStopResult
} from '../../../../../../shared/peer-trial'
import {
  PEER_STOP_KEYS,
  PeerStopParams
} from '../../../../../../shared/rpc-contract/orchestration-peer-params'
import { assertPeerEnvelope, parsePeerBody, peerRefusal } from './peer-refusal'
import { defaultPeerSupervisorSeams } from './peer-process-identity'
import { signalPeerSchedulerStop, writePeerTrialStopMarker } from './peer-supervisor'
import type { PeerBridgeSeams } from './peer-runtime-support'

/**
 * `orchestration.peerStop` (M0 §8.1): ask the supervised scheduler to stop and report that the
 * request was accepted. Acceptance is not quiescence — only `peerStatus` can report the trial
 * actually stopping, and this response deliberately has no field that could be read as "stopped".
 *
 * The durable record and the marker file are written only after the signal reached the recorded
 * process group; a request that could not be delivered is refused, because writing it down would
 * claim an effect that never happened.
 */
export async function runPeerStop(
  params: unknown,
  ctx: RpcContext,
  seams: PeerBridgeSeams = {}
): Promise<PeerTrialStopResult> {
  const envelope = assertPeerEnvelope(params, PEER_STOP_KEYS)
  const request = parsePeerBody(
    PeerStopParams,
    envelope,
    CODES.schemaUnsupported,
    'The stop request'
  )
  const db = ctx.runtime.getOrchestrationDb()
  const record = db.readPeerTrialLaunch(request.launchId)
  if (!record) {
    peerRefusal(CODES.launchNotFound, `No Peer trial launch ${request.launchId} was recorded.`, {
      launchId: request.launchId
    })
  }
  const recorded = db.readPeerTrialStopRequest(record.launchId)
  if (recorded) {
    // Why: the first accepted stop is the answer for every later request. Signalling a second time
    // would not make the trial stop sooner, and a new acceptedAt would misdate the decision.
    return {
      schemaVersion: PEER_TRIAL_SCHEMA_VERSION,
      launchId: record.launchId,
      state: 'stop_requested',
      acceptedAt: recorded.acceptedAt,
      delivery: recorded.delivery,
      replayed: true
    }
  }
  const signal = signalPeerSchedulerStop(record.supervision, {
    ...defaultPeerSupervisorSeams,
    ...seams.supervisor
  })
  if (!signal.delivered) {
    peerRefusal(
      CODES.stopUnavailable,
      `Launch ${record.launchId} has no scheduler process this host can prove it started, so no ` +
        'stop was requested. Read peerStatus: the trial may already be gone, or a process this ' +
        'bridge cannot re-identify may still be running.',
      { launchId: record.launchId, reason: signal.reason }
    )
  }
  if (record.stateDir) {
    writePeerTrialStopMarker(record.stateDir, {
      schemaVersion: PEER_TRIAL_SCHEMA_VERSION,
      launchId: record.launchId,
      reason: request.reason,
      idempotencyKey: request.idempotencyKey,
      requestedAt: new Date().toISOString()
    })
  }
  const stored = db.recordPeerTrialStopRequest({
    launchId: record.launchId,
    idempotencyKey: request.idempotencyKey,
    reason: request.reason,
    delivery: 'sent'
  })
  return {
    schemaVersion: PEER_TRIAL_SCHEMA_VERSION,
    launchId: record.launchId,
    state: 'stop_requested',
    acceptedAt: stored.request.acceptedAt,
    delivery: stored.request.delivery,
    replayed: stored.replayed
  }
}
