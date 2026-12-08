import type { OrchestrationFleetWorker } from '../../../shared/orchestration-fleet-projection'
import type { PeerTrialStatusResult } from '../../../shared/peer-trial'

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

/**
 * Clock view of a host-reported timestamp, for a narrow summary cell.
 *
 * The instant is not re-derived, only rendered at second precision; callers keep the full value as
 * the element's `title` so nothing is lost.
 */
export function formatObservedAtClock(value: string | null | undefined): string {
  if (!value) {
    return 'not reported'
  }
  const parsed = Date.parse(value)
  if (!Number.isFinite(parsed)) {
    return value
  }
  return `${new Date(parsed).toISOString().slice(11, 19)}Z`
}

/**
 * Row-sized stamp for a rail item: `MM-DD HH:mm`, in the same UTC frame the full value uses.
 *
 * Truncating a display value is fine — the caller keeps the untruncated instant as the element's
 * `title`, and the detail pane still shows the full one. An unparsable value is shown as reported
 * rather than replaced with a fabricated time.
 */
export function formatShortStamp(value: string | null | undefined): string {
  if (!value) {
    return '—'
  }
  const parsed = Date.parse(value)
  if (!Number.isFinite(parsed)) {
    return value
  }
  const iso = new Date(parsed).toISOString()
  return `${iso.slice(5, 10)} ${iso.slice(11, 16)}`
}

/** `HH:mm:ss` for the activity tail; the full ISO instant stays in the row title. */
export function formatClockSeconds(value: string | null | undefined): string {
  if (!value) {
    return '—'
  }
  const parsed = Date.parse(value)
  if (!Number.isFinite(parsed)) {
    return value
  }
  return new Date(parsed).toISOString().slice(11, 19)
}

/** The calendar day of a host-reported instant, used only to separate activity rows by day. */
export function formatActivityDay(value: string | null | undefined): string {
  if (!value) {
    return '—'
  }
  const parsed = Date.parse(value)
  if (!Number.isFinite(parsed)) {
    return value
  }
  return new Date(parsed).toISOString().slice(0, 10)
}

/**
 * A launch/Run id shortened for a rail row, keeping the tail (the part that differs run to run).
 * Only a display value: the full id stays in the row's `title` and in the detail pane.
 */
export function compactTraceId(value: string, limit = 18): string {
  if (value.length <= limit) {
    return value
  }
  return `…${value.slice(-(limit - 1))}`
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
