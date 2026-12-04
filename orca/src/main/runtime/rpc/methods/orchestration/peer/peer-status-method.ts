import type { RpcContext } from '../../../core'
import { PEER_TRIAL_ERROR_CODES as CODES } from '../../../../../../shared/orchestration-peer-codes'
import {
  PEER_TRIAL_SCHEMA_VERSION,
  type PeerTrialStatusResult
} from '../../../../../../shared/peer-trial'
import {
  PEER_STATUS_KEYS,
  PeerStatusParams
} from '../../../../../../shared/rpc-contract/orchestration-peer-params'
import { assertPeerEnvelope, parsePeerBody, peerRefusal } from './peer-refusal'
import { resolvePeerTrial } from './peer-plan'
import { readPeerTrialJournal, readPeerTrialJournalLines } from './peer-journal'
import { readPeerSchedulerRefusal } from './peer-log'
import { readPeerOverview } from './peer-overview-projection'
import { defaultPeerSupervisorSeams } from './peer-process-identity'
import { probePeerScheduler } from './peer-supervisor'
import type { PeerBridgeSeams } from './peer-runtime-support'

/**
 * `orchestration.peerStatus` (M0 §5.7 / §8.1): read-only, and honest about three separate
 * authorities. The bridge reports its own launch record, the scheduler's observed process state and
 * the Runner's journal; it never derives the trial state from Board events, never reads a stopped
 * trial as finished, and reports a missing fact as `unknown` with a gap rather than as `0`.
 */
/** The activity rail is a bounded tail; a longer trial streams more, it does not lose one. */
const OVERVIEW_ACTIVITY_LIMIT = 50

export async function runPeerStatus(
  params: unknown,
  ctx: RpcContext,
  seams: PeerBridgeSeams = {}
): Promise<PeerTrialStatusResult> {
  const envelope = assertPeerEnvelope(params, PEER_STATUS_KEYS)
  const request = parsePeerBody(
    PeerStatusParams,
    envelope,
    CODES.schemaUnsupported,
    'The status request'
  )
  const db = ctx.runtime.getOrchestrationDb()
  const record = db.readPeerTrialLaunch(request.launchId)
  if (!record) {
    peerRefusal(CODES.launchNotFound, `No Peer trial launch ${request.launchId} was recorded.`, {
      launchId: request.launchId
    })
  }
  const probe = probePeerScheduler(record.supervision, {
    ...defaultPeerSupervisorSeams,
    ...seams.supervisor
  })
  const journal = readPeerTrialJournal(record.stateDir, seams.journal)
  // Why the scheduler's own log joins the projection: a refusal before the Runner's first journal
  // line otherwise reads as a trial that is merely "unknown", which is what made a silent exit look
  // like a hang. It adds a reason; it never changes the state the journal owns.
  const refusal = readPeerSchedulerRefusal(record.stateDir)
  const overview = readPeerOverview(record.stateDir, {
    evaluatorConfigured: record.plan.evaluator !== null,
    activityLimit: OVERVIEW_ACTIVITY_LIMIT,
    seams: seams.overview,
    journalLines: readPeerTrialJournalLines(record.stateDir, seams.journal)
  })
  const stop = db.readPeerTrialStopRequest(record.launchId)
  // The plan was validated at launch; re-validating it against this request's clock would refuse
  // to report a trial that has since passed its own deadline.
  const resolved = resolvePeerTrial(record.plan)
  const gaps: PeerTrialStatusResult['gaps'] = []
  if (record.state === 'launch_failed') {
    gaps.push({
      code: 'launch_failed',
      detail: record.failureReason ?? 'the launch recorded no failure reason'
    })
  }
  if (probe.state === 'unknown') {
    gaps.push({
      code: 'scheduler_identity_unverifiable',
      detail:
        'the recorded scheduler pid cannot be re-identified on this host, so its state is unknown'
    })
  }
  if (probe.state === 'exited' && !journal.record) {
    gaps.push({
      code: 'scheduler_not_running',
      detail:
        'the supervised scheduler exited; a trial with no journal state is not reported finished'
    })
  }
  if (refusal) {
    gaps.push({
      code: 'scheduler_refused',
      detail: `the supervised scheduler reported ${refusal.code}${
        refusal.detail ? ` (${refusal.detail})` : ''
      }`
    })
  }
  if (journal.gap) {
    gaps.push(journal.gap)
  }
  if (stop && !journal.record) {
    gaps.push({
      code: 'quiescence_unproven',
      detail:
        'a stop was requested and the signal was delivered, but no Runner journal confirms quiescence'
    })
  }
  return {
    schemaVersion: PEER_TRIAL_SCHEMA_VERSION,
    launchId: record.launchId,
    state:
      record.state === 'launch_failed' ? 'launch_failed' : (journal.record?.state ?? 'unknown'),
    planSha256: record.planSha256,
    projection: {
      launch: {
        state: record.state === 'launch_failed' ? 'launch_failed' : 'accepted',
        source: 'native_bridge',
        observedAt: record.updatedAt
      },
      scheduler: { state: probe.state, source: 'native_process', observedAt: probe.observedAt },
      stop: {
        state: stop ? 'requested' : 'none',
        source: 'native_bridge',
        observedAt: stop?.acceptedAt ?? null
      },
      trial: {
        state: journal.record?.state ?? 'unknown',
        source: journal.record ? 'runner_journal' : 'unknown',
        observedAt: journal.record?.observedAt ?? null
      }
    },
    counts: { ...resolved, source: 'plan', observedAt: record.createdAt },
    overview,
    gaps
  }
}
