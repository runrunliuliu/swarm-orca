import type { OrchestrationFleetWorker } from '../../../shared/orchestration-fleet-projection'
import type { PeerTrialStatusResult } from '../../../shared/peer-trial'
import { translate } from '@/i18n/i18n'

/**
 * Display-only projections for the minimum Runs/Workers/Board view (D6, #141).
 *
 * Every function here maps a fact the native layer already decided onto a label or a glyph. None of
 * them infers state: no renderer-owned status cache, no "the terminal has been quiet so it exited",
 * no zero for a missing usage counter. That is the M0 §5.7 rule the UI has to keep — the projection
 * is the authority and this module only chooses words.
 */

/**
 * The Runner's persisted trial states (D4 §4) plus the two facts the bridge can report itself.
 * `unknown` is a real answer: a missing journal line is not "not started".
 */
export type PeerTrialPhase =
  | 'accepted'
  | 'preparing'
  | 'running'
  | 'stopping'
  | 'settling'
  | 'finished'
  | 'failed'
  | 'unknown'

const PHASE_BY_STATE: Record<string, PeerTrialPhase> = {
  accepted: 'accepted',
  prepared: 'preparing',
  provisioning: 'preparing',
  running: 'running',
  stopping: 'stopping',
  quiescent: 'settling',
  captured: 'settling',
  released: 'settling',
  archived: 'finished',
  launch_failed: 'failed'
}

export function peerTrialPhase(state: string | null | undefined): PeerTrialPhase {
  if (!state) {
    return 'unknown'
  }
  return PHASE_BY_STATE[state] ?? 'unknown'
}

export type PeerTrialTone = 'live' | 'pending' | 'stopped' | 'failed' | 'unknown'

export function peerTrialTone(phase: PeerTrialPhase): PeerTrialTone {
  switch (phase) {
    case 'accepted':
    case 'preparing':
      return 'pending'
    case 'running':
      return 'live'
    case 'stopping':
    case 'settling':
      return 'pending'
    case 'finished':
      return 'stopped'
    case 'failed':
      return 'failed'
    case 'unknown':
      return 'unknown'
  }
}

/**
 * One line an operator can act on, built from the three authorities `peerStatus` projects.
 *
 * A dead scheduler with no journal is `unknown`, not finished; a delivered stop with no journal
 * evidence is `stop_requested`, not stopped. Those two sentences exist because the bridge refuses to
 * collapse them, and the UI must not collapse them either.
 */
export function peerTrialHeadline(status: PeerTrialStatusResult): {
  phase: PeerTrialPhase
  tone: PeerTrialTone
  label: string
  detail: string
} {
  const phase = peerTrialPhase(status.state)
  const tone = peerTrialTone(phase)
  const scheduler = status.projection.scheduler.state
  const trialSource = status.projection.trial.source
  const stop = status.projection.stop.state
  const parts: string[] = []
  if (phase === 'unknown') {
    parts.push(
      trialSource === 'runner_journal'
        ? 'The Runner journal reported a state this build does not know.'
        : 'No Runner journal has answered yet, so the trial state is unknown — not "not started".'
    )
  }
  if (scheduler === 'exited') {
    parts.push('The supervised scheduler process is gone; that is not a finished trial.')
  } else if (scheduler === 'unknown') {
    parts.push('The recorded scheduler process cannot be re-identified on this host.')
  }
  if (stop === 'requested' && phase !== 'finished') {
    parts.push('A stop was accepted and delivered; quiescence still has to be observed.')
  }
  if (status.gaps.length > 0) {
    parts.push(...status.gaps.map((gap) => gap.detail))
  }
  let label: string
  switch (phase) {
    case 'accepted':
      label = 'Launch accepted'
      break
    case 'preparing':
      label = 'Preparing worktrees'
      break
    case 'running':
      label = 'Running'
      break
    case 'stopping':
      label = 'Stopping'
      break
    case 'settling':
      label = 'Stopping · capturing evidence'
      break
    case 'finished':
      label = 'Archived'
      break
    case 'failed':
      label = 'Launch failed'
      break
    case 'unknown':
      label = 'Unknown'
      break
  }
  if (stop === 'requested' && phase !== 'finished' && phase !== 'failed') {
    label = `Stop requested · ${label.toLowerCase()}`
  }
  return {
    phase,
    tone,
    label,
    detail: parts.length > 0 ? parts.join(' ') : 'No reported gap.'
  }
}

/**
 * The canonical agent-state glyph for one Worker row.
 *
 * `liveness.verdict` is the native process verdict (`live` / `unverifiable` / `exited`) and is shown
 * as such; the stage only refines the *live* case. An exited Worker without an outcome is
 * `unverifiable`, never `done` — the same rule the fleet projection already states.
 */
export function workerDotState(
  worker: Pick<OrchestrationFleetWorker, 'liveness' | 'stage' | 'outcome'>
): 'working' | 'blocked' | 'waiting' | 'done' | 'failed' | 'idle' | 'unverifiable' {
  if (worker.liveness.verdict === 'exited') {
    if (worker.outcome === 'succeeded') {
      return 'done'
    }
    if (worker.outcome === 'failed') {
      return 'failed'
    }
    return 'unverifiable'
  }
  if (worker.liveness.verdict === 'unverifiable') {
    return 'unverifiable'
  }
  switch (worker.stage.activity) {
    case 'working':
      return 'working'
    case 'blocked':
      return 'blocked'
    case 'waiting':
      return 'waiting'
    case 'done':
      return worker.outcome === 'failed' ? 'failed' : 'done'
    case 'unknown':
      return 'unverifiable'
  }
}

/** Why a Worker row cannot be opened from here, or null when it can. */
export function workerTerminalLink(worker: { agentTerminalHandle: string | null }): {
  handle: string
} | null {
  const handle = worker.agentTerminalHandle?.trim()
  return handle ? { handle } : null
}

/**
 * Per-Run stop has no UI authority in this build.
 *
 * §4.3 teardown belongs to the trial's lifecycle owner: the scheduler asks, the per-Run controller
 * performs. `orchestration.operatorStop` is the audited *fallback* for a lost owner and requires a
 * Dispatch id + actor + reason, which is an operator action, not a fleet button. So the Runs view
 * stops the **trial** (the one route M0 §8 froze) and says per-Run stop is unavailable rather than
 * presenting a control that would have to impersonate an owner.
 */
export function perRunStopAvailability(): { enabled: false; reason: string } {
  return {
    enabled: false,
    reason:
      'A Run is stopped by its own lifecycle owner: stop the trial, or use the audited operator ' +
      'stop from the CLI for a Dispatch whose owner is gone.'
  }
}

/** Board refusal → the state the panel must show, by the bridge's own code (§5.6). */
export type BoardPanelFailure =
  | 'board_disabled'
  | 'board_snapshot_stale'
  | 'board_quota_exceeded'
  | 'board_member_revoked'
  | 'board_observer_required'
  | 'forbidden'
  | 'unavailable'
  | 'error'

export function boardFailureKind(error: unknown): BoardPanelFailure {
  const code =
    typeof error === 'object' && error !== null && typeof Reflect.get(error, 'code') === 'string'
      ? (Reflect.get(error, 'code') as string)
      : null
  switch (code) {
    case 'board_disabled':
    case 'board_snapshot_stale':
    case 'board_quota_exceeded':
    case 'board_member_revoked':
    case 'board_observer_required':
    case 'forbidden':
      return code
    default:
      return code === 'method_not_found' || code === 'capability_missing' ? 'unavailable' : 'error'
  }
}

export const BOARD_FAILURE_COPY: Record<BoardPanelFailure, string> = {
  board_disabled:
    'This Run has no shared Board. Board OFF means no Board sharing — it is not an empty Board.',
  board_snapshot_stale: 'That export page belongs to an older snapshot; reload the Board.',
  board_quota_exceeded:
    'The Board refused this read because its access budget is exhausted. Nothing was served.',
  board_member_revoked: 'That member was revoked: membership ends before the process settles.',
  board_observer_required: 'This caller is an active member, so it may not use the observer view.',
  forbidden: 'This client is not allowed to read orchestration state on that host.',
  unavailable: 'This host does not advertise the Native Board capability.',
  error: translate(
    'auto.lib.peer.runs.projection.f8a8f0b185',
    'The Board could not be read. What is shown is the last page that did load.'
  )
}

/**
 * A trial counter that is missing stays unknown.
 *
 * `peerStatus.counts` always comes from the recorded plan, so it cannot be partial; this helper exists
 * so the view never renders `0` for a field the plan did not carry (a worker limit of 0 would read as
 * "no concurrency allowed" instead of "not reported").
 */
export function plannedCount(
  counts: Partial<PeerTrialStatusResult['counts']> | null | undefined,
  key: keyof PeerTrialStatusResult['counts']
): number | null {
  const value = counts?.[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** Display helper: never re-derives a timestamp, only formats the one the host reported. */
export function formatObservedAt(value: string | null | undefined): string {
  if (!value) {
    return 'not reported'
  }
  const parsed = Date.parse(value)
  if (!Number.isFinite(parsed)) {
    return value
  }
  return new Date(parsed).toISOString().replace('T', ' ').replace('.000Z', 'Z')
}
