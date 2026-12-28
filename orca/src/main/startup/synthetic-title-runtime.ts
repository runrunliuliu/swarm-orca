import { registerPaneKeyTeardownListener, getPtyIdForPaneKey } from '../ipc/pty'
import { agentHookServer } from '../agent-hooks/server'
import type { AgentStatusState } from '../../shared/agent-status-types'
import {
  getSyntheticAgentTitleProfile,
  shouldDriveSyntheticAgentTitleFromHook,
  type SyntheticAgentTitleProfile
} from '../../shared/synthetic-agent-title'
import {
  advanceSyntheticTitleSpinnerEntries,
  getSyntheticTitleSpinnerPaneKeyToStop,
  type SyntheticTitleSpinnerEntry
} from '../synthetic-title-spinner'
import { shouldSendSyntheticTitleFrame } from '../synthetic-title-visibility'
import { shouldCopySyntheticTitleFrameToPtyData } from '../synthetic-title-frame-routing'
import { mainProcessState as state } from './main-process-state'

// Why: cursor-agent re-emits its own OSC title on every redraw, overwriting a one-shot frame — so re-assert a working frame on an interval.
// 80ms matches Pi's cadence (smooth but under the IPC budget). opencode needs only one frame but reuses this for consistent animated UX.
const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']
const SPINNER_INTERVAL_MS = 80

type PaneSyntheticTitleSpinner = SyntheticTitleSpinnerEntry<SyntheticAgentTitleProfile> & {
  // Why: the pane→pty map is rekeyed independently of hook authority; the PTY that
  // received the last delivered frame is the only safe target for a title clear.
  ptyId: string
  // Why: throttled frames never reach the tracker, so the guard must compare against
  // the last frame actually ingested — not the frame index the timer last computed.
  lastWorkingTitle: string | null
}

const syntheticTitleSpinnerByPaneKey = new Map<string, PaneSyntheticTitleSpinner>()
let syntheticTitleSpinnerTimer: ReturnType<typeof setInterval> | null = null

function isSyntheticTitleWindowVisible(): boolean {
  const window = state.mainWindow
  return window !== null && !window.isDestroyed() && window.isVisible() && !window.isMinimized()
}

function sendSyntheticTitle(ptyId: string, data: string, options: { force?: boolean } = {}): boolean {
  const window = state.mainWindow
  if (!window || window.isDestroyed()) {
    return false
  }
  // Why: throttle decorative spinner frames (up to 80ms/agent); final/permission frames are forced because they drive BEL.
  if (
    !shouldSendSyntheticTitleFrame({
      force: options.force === true,
      windowVisible: isSyntheticTitleWindowVisible()
    })
  ) {
    return false
  }
  // Why: feed the per-PTY tracker directly, never onPtyData — emulator/tails/transcripts/stats must not see fabricated bytes.
  state.runtime?.ingestSyntheticTitleFrame(ptyId, data)
  // Why: only the kill-switch-off renderer byte-parses synthetic frames; under main authority the copy mints phantom ACKs (see synthetic-title-frame-routing.ts).
  if (shouldCopySyntheticTitleFrameToPtyData(state.store?.getSettings())) {
    window.webContents.send('pty:data', { id: ptyId, data })
  }
  return state.runtime !== null
}

function canSendDecorativeSyntheticTitle(): boolean {
  return shouldSendSyntheticTitleFrame({
    force: false,
    windowVisible: isSyntheticTitleWindowVisible()
  })
}

export function stopSyntheticTitleSpinner(paneKey: string): void {
  if (syntheticTitleSpinnerByPaneKey.delete(paneKey)) {
    stopSyntheticTitleSpinnerTimerIfIdle()
  }
}

/** Retire a spinner whose status row is gone while its PTY still lives: the last
 *  delivered braille frame would otherwise stay frozen as the pane's title and keep
 *  classifying `working` forever (#632). Only clears when the tracked title is still
 *  exactly our last delivered working frame — a real OSC title that landed since is
 *  never overwritten. */
function clearFrozenSyntheticWorkingTitle(entry: PaneSyntheticTitleSpinner): void {
  if (!entry.lastWorkingTitle) {
    return
  }
  const lastTitle = state.runtime?.getLastTrackedTitleForPty(entry.ptyId)
  if (lastTitle !== entry.lastWorkingTitle) {
    return
  }
  sendSyntheticTitle(entry.ptyId, `\x1b]0;${entry.profile.idleLabel}\x07`, { force: true })
}

export function stopSyntheticTitleSpinnerAndClearTitle(paneKey: string): void {
  const entry = syntheticTitleSpinnerByPaneKey.get(paneKey)
  if (!entry) {
    return
  }
  syntheticTitleSpinnerByPaneKey.delete(paneKey)
  stopSyntheticTitleSpinnerTimerIfIdle()
  clearFrozenSyntheticWorkingTitle(entry)
}

export function stopAllSyntheticTitleSpinners(): void {
  syntheticTitleSpinnerByPaneKey.clear()
  stopSyntheticTitleSpinnerTimer()
}

export function stopSyntheticTitleSpinnerTimer(): void {
  if (syntheticTitleSpinnerTimer) {
    clearInterval(syntheticTitleSpinnerTimer)
    syntheticTitleSpinnerTimer = null
  }
}

function stopSyntheticTitleSpinnerTimerIfIdle(): void {
  if (syntheticTitleSpinnerByPaneKey.size === 0) {
    stopSyntheticTitleSpinnerTimer()
  }
}

function tickSyntheticTitleSpinners(): void {
  if (!canSendDecorativeSyntheticTitle()) {
    stopSyntheticTitleSpinnerTimer()
    return
  }
  const ticks = advanceSyntheticTitleSpinnerEntries<
    SyntheticAgentTitleProfile,
    PaneSyntheticTitleSpinner
  >({
    entries: syntheticTitleSpinnerByPaneKey,
    frameCount: SPINNER_FRAMES.length,
    // Why: frames belong to the PTY that received the last delivered one, never to whatever
    // the pane→pty map says this instant — a remap must retire the old frame, not leak a
    // stale tick onto the new PTY. Mismatch/unmapped both drop; the frozen title is cleared
    // on the stored PTY and a replacement hook re-creates the spinner if still working.
    getPtyIdForPaneKey: (paneKey) => {
      const entry = syntheticTitleSpinnerByPaneKey.get(paneKey)
      if (!entry) {
        return undefined
      }
      const mappedPtyId = getPtyIdForPaneKey(paneKey)
      if (!mappedPtyId) {
        return undefined
      }
      if (mappedPtyId !== entry.ptyId) {
        clearFrozenSyntheticWorkingTitle(entry)
        entry.lastWorkingTitle = null
        return undefined
      }
      return entry.ptyId
    },
    onDrop: (_paneKey, entry) => clearFrozenSyntheticWorkingTitle(entry)
  })
  for (const tick of ticks) {
    const titleText = `${SPINNER_FRAMES[tick.frame]} ${tick.profile.workingLabel}`
    const entry = syntheticTitleSpinnerByPaneKey.get(tick.paneKey)
    if (sendSyntheticTitle(tick.ptyId, `\x1b]0;${titleText}\x07`) && entry) {
      entry.lastWorkingTitle = titleText
    }
  }
  stopSyntheticTitleSpinnerTimerIfIdle()
}

function ensureSyntheticTitleSpinnerTimer(): void {
  if (
    syntheticTitleSpinnerTimer ||
    syntheticTitleSpinnerByPaneKey.size === 0 ||
    !canSendDecorativeSyntheticTitle()
  ) {
    return
  }
  // Why: one shared timer for all spinners — per-pane intervals multiplied idle wakeups when several agents were working.
  syntheticTitleSpinnerTimer = setInterval(tickSyntheticTitleSpinners, SPINNER_INTERVAL_MS)
}

export function resumeSyntheticTitleSpinnerTimer(): void {
  ensureSyntheticTitleSpinnerTimer()
}

function migrateSyntheticTitleSpinnerForPaneAuthorityTransfer(transfer: {
  fromPaneKey: string
  toPaneKey: string
}): void {
  const entry = syntheticTitleSpinnerByPaneKey.get(transfer.fromPaneKey)
  if (!entry) {
    return
  }
  const targetPtyId = getPtyIdForPaneKey(transfer.toPaneKey)
  // Why: pane→pty is a direct map, so the destination may be unmapped or another PTY's —
  // only a verified same-PTY destination inherits the spinner; anything else retires ours
  // on the stored PTY that actually holds the frozen frame, leaving a busy destination untouched.
  if (!syntheticTitleSpinnerByPaneKey.has(transfer.toPaneKey) && targetPtyId === entry.ptyId) {
    syntheticTitleSpinnerByPaneKey.delete(transfer.fromPaneKey)
    syntheticTitleSpinnerByPaneKey.set(transfer.toPaneKey, entry)
    return
  }
  syntheticTitleSpinnerByPaneKey.delete(transfer.fromPaneKey)
  stopSyntheticTitleSpinnerTimerIfIdle()
  clearFrozenSyntheticWorkingTitle(entry)
}

export function driveSyntheticTitleFromHook(
  paneKey: string,
  agentState: AgentStatusState,
  profile: SyntheticAgentTitleProfile
): void {
  const ptyId = getPtyIdForPaneKey(paneKey)
  if (!ptyId) {
    return
  }
  // Why: a hook arriving after the pane→pty map moved must retire the frame frozen on the
  // stored PTY before this entry is rebuilt or stopped against the new PTY — otherwise the
  // old PTY keeps a working title nothing will ever clear.
  const stale = syntheticTitleSpinnerByPaneKey.get(paneKey)
  if (stale && stale.ptyId !== ptyId) {
    clearFrozenSyntheticWorkingTitle(stale)
    syntheticTitleSpinnerByPaneKey.delete(paneKey)
    stopSyntheticTitleSpinnerTimerIfIdle()
  }
  if (agentState === 'working') {
    // Why: emit the first frame immediately so the spinner is visible now, not up to 80ms later at the next interval tick.
    const existing = syntheticTitleSpinnerByPaneKey.get(paneKey)
    const frame = existing ? existing.frame : 0
    const titleText = `${SPINNER_FRAMES[frame]} ${profile.workingLabel}`
    const delivered = sendSyntheticTitle(ptyId, `\x1b]0;${titleText}\x07`)
    if (existing) {
      // Why: refresh the profile so a mid-pane agent-type change lands on the right idle/permission labels at terminal state.
      existing.profile = profile
      if (delivered) {
        existing.lastWorkingTitle = titleText
      }
      return
    }
    syntheticTitleSpinnerByPaneKey.set(paneKey, {
      frame,
      profile,
      ptyId,
      lastWorkingTitle: delivered ? titleText : null
    })
    ensureSyntheticTitleSpinnerTimer()
    return
  }
  // Why: stop the spinner first so the next tick can't race the state back to "working", then inject the terminal frame.
  // Permission frames add a trailing BEL to light up user-input states; done frames omit it (completion notifications own that attention).
  stopSyntheticTitleSpinner(paneKey)
  const needsUserInput = agentState === 'blocked' || agentState === 'waiting'
  const label = needsUserInput ? profile.permissionLabel : profile.idleLabel
  sendSyntheticTitle(ptyId, `\x1b]0;${label}\x07${needsUserInput ? '\x07' : ''}`, { force: true })
}

export function initializeSyntheticTitleRuntime(): void {
  // Why: on PTY teardown drop the spinner entry explicitly, else the shared timer keeps ticking with sendSyntheticTitle no-oping forever.
  registerPaneKeyTeardownListener((paneKey) => stopSyntheticTitleSpinner(paneKey))
  // Why: the spinner is a stand-in for a live hook status, so it must retire with the row it
  // stands in for — otherwise a pane whose status was cleared, dismissed, or had its authority
  // retired keeps rotating a working title long after the agent finished (#13890, #632). All
  // three paths are covered: the pane-scoped clear fan-out (connection-scoped transient clears
  // carry no pane key on purpose), user dismissal via status drop, and authority retirement.
  agentHookServer.subscribePaneStatusClear((clear) => {
    const paneKey = getSyntheticTitleSpinnerPaneKeyToStop(clear)
    if (paneKey) {
      stopSyntheticTitleSpinnerAndClearTitle(paneKey)
    }
  })
  agentHookServer.subscribeStatusDrop(stopSyntheticTitleSpinnerAndClearTitle)
  agentHookServer.subscribePaneAuthorityTransfer(migrateSyntheticTitleSpinnerForPaneAuthorityTransfer)
}

export function driveSyntheticTitleForAgentStatus(
  paneKey: string,
  agentType: string | null | undefined,
  agentState: AgentStatusState
): void {
  const profile = getSyntheticAgentTitleProfile(agentType)
  if (profile && shouldDriveSyntheticAgentTitleFromHook(agentType, agentState)) {
    driveSyntheticTitleFromHook(paneKey, agentState, profile)
  }
}
