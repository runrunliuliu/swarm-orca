import type { TuiAgent } from '../../shared/tui-agent'
import { isDevinComposerReady } from './devin-terminal-readiness'

/**
 * Devin CLI EmptyResponse fast-retry (#791): on `Model returned no response` /
 * `The model ended its turn without a response`, wait for output quiet, confirm
 * the composer is live, and re-send a short continue prompt while the KV cache
 * is still warm — then hard-stop after `maxRetries` consecutive failures.
 *
 * Scope: only PTYs whose agent resolves to 'devin'; every other agent returns
 * before any state is allocated. Detection scans only newly appended output
 * (a bounded carry covers markers split across chunks), so scrollback never
 * retriggers. One debounce and one quiet-window timer per PTY, cleared on
 * teardown; no polling.
 *
 * Config: `ORCA_DEVIN_EMPTY_RESPONSE_RETRY=0|false|off` disables;
 * `ORCA_DEVIN_EMPTY_RESPONSE_MAX_RETRIES` overrides the consecutive-send cap.
 */

export const DEVIN_EMPTY_RESPONSE_RETRY_TEXT = '继续'
export const DEVIN_EMPTY_RESPONSE_BREAKER_TEXT =
  '继续。若上一次工具调用没有产生响应，请把单次大段写入拆成多次小写入再试。'

const EMPTY_RESPONSE_TITLE_NEEDLE = 'model returned no response'
const EMPTY_RESPONSE_BODY_NEEDLE = 'the model ended its turn without a response'
// Why bounded: the two lines print adjacent; the gap covers wrapped rendering.
const EMPTY_RESPONSE_MAX_GAP = 1_200
// Why 4 KB: longer than the marker pair plus repaints, tiny on the common path.
const SCAN_CARRY_CHARS = 4_096
const SCAN_PREFILTER_CHARS = 256
const DEFAULT_DEBOUNCE_MS = 2_500
const DEFAULT_QUIET_MS = 8_000
const DEFAULT_MAX_RETRIES = 3
const MAX_READY_WAITS = 4
// Live-tail window that must still show the error before a retry is sent.
const RESOLVED_TAIL_WINDOW_CHARS = 2_048

export type DevinEmptyResponseRetryConfig = {
  enabled: boolean
  maxRetries: number
  debounceMs: number
  quietMs: number
  retryText: string
  breakerText: string
}

export type DevinEmptyResponseRetryDeps = {
  getConfig(): DevinEmptyResponseRetryConfig
  /** Returns false when the PTY refused the write. */
  writeInput(ptyId: string, data: string): boolean
  /** Live emulator grid for the composer-ready check; null = no trustworthy screen. */
  readScreenLines(ptyId: string): readonly string[] | null
  /** Bottom of the retained tail; null/undefined skips the resolved check. */
  readTailBottom?(ptyId: string): string | null
}

type DevinRetryPtyState = {
  offset: number // normalized chars scanned; `carry` is the stream suffix
  carry: string
  lastMarkerAbsEnd: number // absolute end offset of the last counted marker pair
  consecutiveEmpty: number
  retriesSent: number
  tripped: boolean
  pendingRetry: boolean
  readyWaits: number
  retryTimer: ReturnType<typeof setTimeout> | null
  awaitingOutcome: boolean
  outcomeTimer: ReturnType<typeof setTimeout> | null
  outcomeArmCount: number // consecutiveEmpty snapshot when the window (re)armed
}

export function resolveDevinEmptyResponseRetryConfig(): DevinEmptyResponseRetryConfig {
  const disabled = /^(0|false|off)$/i.test(
    process.env.ORCA_DEVIN_EMPTY_RESPONSE_RETRY?.trim() ?? ''
  )
  const parsedMax = Number.parseInt(
    process.env.ORCA_DEVIN_EMPTY_RESPONSE_MAX_RETRIES?.trim() ?? '',
    10
  )
  const maxRetries =
    Number.isFinite(parsedMax) && parsedMax >= 0 ? Math.min(parsedMax, 10) : DEFAULT_MAX_RETRIES
  return {
    enabled: !disabled && maxRetries > 0,
    maxRetries,
    debounceMs: DEFAULT_DEBOUNCE_MS,
    quietMs: DEFAULT_QUIET_MS,
    retryText: DEVIN_EMPTY_RESPONSE_RETRY_TEXT,
    breakerText: DEVIN_EMPTY_RESPONSE_BREAKER_TEXT
  }
}

function newPtyState(): DevinRetryPtyState {
  return {
    offset: 0,
    carry: '',
    lastMarkerAbsEnd: -1,
    consecutiveEmpty: 0,
    retriesSent: 0,
    tripped: false,
    pendingRetry: false,
    readyWaits: 0,
    retryTimer: null,
    awaitingOutcome: false,
    outcomeTimer: null,
    outcomeArmCount: 0
  }
}

function streakActive(state: DevinRetryPtyState): boolean {
  return (
    state.consecutiveEmpty > 0 || state.retriesSent > 0 || state.tripped || state.awaitingOutcome
  )
}

const EMPTY_RESPONSE_PREFILTER_RE = /no response|ended its turn/i

export class DevinEmptyResponseRetryTracker {
  private readonly states = new Map<string, DevinRetryPtyState>()

  constructor(private readonly deps: DevinEmptyResponseRetryDeps) {}

  /** Test/diagnostic seam: live timer handles across all tracked PTYs. */
  get activeTimerCount(): number {
    let count = 0
    for (const state of this.states.values()) {
      count += (state.retryTimer ? 1 : 0) + (state.outcomeTimer ? 1 : 0)
    }
    return count
  }

  get trackedPtyCount(): number {
    return this.states.size
  }

  /** Feed one normalized PTY chunk; anything but 'devin' returns before state. */
  observePtyOutput(ptyId: string, agent: TuiAgent | null, chunkText: string): void {
    if (agent !== 'devin' || chunkText.length === 0) {
      return
    }
    let state = this.states.get(ptyId)
    if (!state) {
      state = newPtyState()
      this.states.set(ptyId, state)
    }
    if (state.outcomeTimer) {
      this.armOutcomeWindow(state, ptyId, state.outcomeArmCount)
    }
    const newEvents = this.countNewEmptyResponses(state, chunkText)
    if (newEvents > 0) {
      state.consecutiveEmpty += newEvents
      this.armOutcomeWindow(state, ptyId)
      this.armRetryDebounce(state, ptyId)
    } else {
      this.slideRetryDebounce(state, ptyId)
    }
    // Why after detection: carry/offset describe text already scanned, and the
    // pair-end dedup above needs the pre-chunk offsets.
    const combined = state.carry + chunkText
    state.carry = combined.length > SCAN_CARRY_CHARS ? combined.slice(-SCAN_CARRY_CHARS) : combined
    state.offset += chunkText.length
  }

  /** Any PTY write (keystrokes, Ctrl-C, orchestrated sends) cancels a pending retry. */
  observePtyInput(ptyId: string): void {
    const state = this.states.get(ptyId)
    if (!state) {
      return
    }
    this.clearRetryTimer(state)
    state.pendingRetry = false
    state.readyWaits = 0
  }

  observePtyExit(ptyId: string): void {
    const state = this.states.get(ptyId)
    if (!state) {
      return
    }
    this.clearRetryTimer(state)
    if (state.outcomeTimer) {
      clearTimeout(state.outcomeTimer)
      state.outcomeTimer = null
    }
    this.states.delete(ptyId)
  }

  dispose(): void {
    for (const ptyId of this.states.keys()) {
      this.observePtyExit(ptyId)
    }
  }

  // Dedup is positional: a pair counts once, when its end offset first becomes
  // visible, so a straddling marker counts once and scrollback never recounts.
  private countNewEmptyResponses(state: DevinRetryPtyState, chunkText: string): number {
    const carry = state.carry
    if (!this.mayContainMarker(carry, chunkText)) {
      return 0
    }
    const haystack = `${carry}${chunkText}`.toLowerCase()
    const base = state.offset - carry.length
    let count = 0
    let searchFrom = 0
    for (;;) {
      const titleIndex = haystack.indexOf(EMPTY_RESPONSE_TITLE_NEEDLE, searchFrom)
      if (titleIndex === -1) {
        break
      }
      const bodyIndex = haystack.indexOf(
        EMPTY_RESPONSE_BODY_NEEDLE,
        titleIndex + EMPTY_RESPONSE_TITLE_NEEDLE.length
      )
      if (bodyIndex === -1 || bodyIndex - titleIndex > EMPTY_RESPONSE_MAX_GAP) {
        searchFrom = titleIndex + EMPTY_RESPONSE_TITLE_NEEDLE.length
        continue
      }
      const pairEndAbs = base + bodyIndex + EMPTY_RESPONSE_BODY_NEEDLE.length
      searchFrom = bodyIndex + EMPTY_RESPONSE_BODY_NEEDLE.length
      if (pairEndAbs <= state.lastMarkerAbsEnd) {
        continue
      }
      state.lastMarkerAbsEnd = pairEndAbs
      count += 1
    }
    return count
  }

  private mayContainMarker(carry: string, chunkText: string): boolean {
    if (EMPTY_RESPONSE_PREFILTER_RE.test(chunkText)) {
      return true
    }
    const boundary = `${carry.slice(-SCAN_PREFILTER_CHARS)}${chunkText.slice(0, SCAN_PREFILTER_CHARS)}`
    return EMPTY_RESPONSE_PREFILTER_RE.test(boundary)
  }

  private armRetryDebounce(state: DevinRetryPtyState, ptyId: string): void {
    const config = this.deps.getConfig()
    if (!config.enabled || state.tripped || state.retriesSent >= config.maxRetries) {
      state.pendingRetry = false
      state.tripped = state.tripped || state.retriesSent >= config.maxRetries
      this.clearRetryTimer(state)
      return
    }
    state.pendingRetry = true
    state.readyWaits = 0
    this.slideRetryDebounce(state, ptyId)
  }

  // True output-silence debounce: every chunk while pending pushes the send
  // out, so the check always runs after the error block goes quiet.
  private slideRetryDebounce(state: DevinRetryPtyState, ptyId: string): void {
    if (!state.pendingRetry) {
      return
    }
    this.clearRetryTimer(state)
    const config = this.deps.getConfig()
    state.retryTimer = setTimeout(() => this.fireRetry(ptyId, state), config.debounceMs)
  }

  private clearRetryTimer(state: DevinRetryPtyState): void {
    if (state.retryTimer) {
      clearTimeout(state.retryTimer)
      state.retryTimer = null
    }
  }

  private fireRetry(ptyId: string, state: DevinRetryPtyState): void {
    state.retryTimer = null
    if (!state.pendingRetry || !this.states.has(ptyId)) {
      return
    }
    const config = this.deps.getConfig()
    if (!config.enabled || state.tripped || state.retriesSent >= config.maxRetries) {
      state.pendingRetry = false
      state.tripped = state.tripped || state.retriesSent >= config.maxRetries
      return
    }
    // Why the tail check: the debounce can outlive the failure — a turn that
    // recovered on its own pushes the error out of the live tail, and sending
    // `继续` into a healthy composer injects an unsolicited user message.
    const tailBottom = this.deps.readTailBottom?.(ptyId)
    if (tailBottom != null && !tailBottomHasEmptyResponse(tailBottom)) {
      this.resetStreak(state)
      return
    }
    if (!isDevinComposerReady(this.deps.readScreenLines(ptyId))) {
      // Bounded re-checks: a permission/trust dialog can park the composer;
      // wait a few debounce windows, then leave the error for a human.
      state.readyWaits += 1
      if (state.readyWaits <= MAX_READY_WAITS) {
        state.retryTimer = setTimeout(() => this.fireRetry(ptyId, state), config.debounceMs)
      } else {
        state.pendingRetry = false
        state.readyWaits = 0
      }
      return
    }
    state.readyWaits = 0
    state.pendingRetry = false
    const attempt = state.retriesSent + 1
    const breaker = config.maxRetries >= 3 && attempt >= config.maxRetries
    const payload = breaker ? config.breakerText : config.retryText
    if (!this.deps.writeInput(ptyId, `${payload}\r`)) {
      // A refused write means the PTY is gone; drop state so timers cannot
      // fire into a dead record.
      this.observePtyExit(ptyId)
      return
    }
    state.retriesSent = attempt
    state.awaitingOutcome = true
    state.outcomeArmCount = state.consecutiveEmpty
    this.armOutcomeWindow(state, ptyId, state.outcomeArmCount)
  }

  // Quiet-window watch armed while a streak is live; slides on every chunk and
  // fires only after `quietMs` of silence. No new marker since the snapshot
  // means the turn resolved — reset so a later EmptyResponse starts fresh.
  private armOutcomeWindow(
    state: DevinRetryPtyState,
    ptyId: string,
    armCount = state.consecutiveEmpty
  ): void {
    const config = this.deps.getConfig()
    state.outcomeArmCount = armCount
    if (state.outcomeTimer) {
      clearTimeout(state.outcomeTimer)
    }
    state.outcomeTimer = setTimeout(() => this.fireOutcome(ptyId, state), config.quietMs)
  }

  private fireOutcome(ptyId: string, state: DevinRetryPtyState): void {
    state.outcomeTimer = null
    if (!this.states.has(ptyId)) {
      return
    }
    const config = this.deps.getConfig()
    if (!config.enabled || state.consecutiveEmpty === state.outcomeArmCount) {
      this.resetStreak(state)
      return
    }
    // A marker landed inside the window: the streak stands and the retry
    // debounce owns the next send; keep watching for the eventual quiet end.
    state.awaitingOutcome = false
    if (streakActive(state)) {
      this.armOutcomeWindow(state, ptyId, state.consecutiveEmpty)
    }
  }

  private resetStreak(state: DevinRetryPtyState): void {
    state.consecutiveEmpty = 0
    state.retriesSent = 0
    state.tripped = false
    state.pendingRetry = false
    state.awaitingOutcome = false
    state.readyWaits = 0
    this.clearRetryTimer(state)
    if (state.outcomeTimer) {
      clearTimeout(state.outcomeTimer)
      state.outcomeTimer = null
    }
  }
}

function tailBottomHasEmptyResponse(tailBottom: string): boolean {
  const window = tailBottom.slice(-RESOLVED_TAIL_WINDOW_CHARS).toLowerCase()
  return window.includes(EMPTY_RESPONSE_TITLE_NEEDLE) && window.includes(EMPTY_RESPONSE_BODY_NEEDLE)
}
