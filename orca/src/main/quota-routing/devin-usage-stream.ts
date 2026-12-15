import type { PoolWindowObservation } from '../../shared/agent-quota-routing-types'
import {
  parseDevinUsageOutput,
  stripPtyAnsiEscapes,
  type DevinObservedWindows
} from './devin-usage-banner-parser'

// Per-source (PTY) streaming state for passive Devin quota capture. PTY chunks
// split anywhere, so a Daily/Weekly row or the startup banner can arrive across
// blocks; every chunk is buffered per source so a fragment like "Da"+"ily"
// still completes, while each source keeps only its own trailing partial line.
// Only quota-looking tails are retained, and everything here is memory-only:
// a restart simply re-observes.

export type DevinUsageStreamHit = {
  primaryWindow?: PoolWindowObservation
  secondaryWindow?: PoolWindowObservation
}

const MAX_BUFFERED_CHARS = 16_384
const MAX_TRACKED_SOURCES = 256
const LINE_BREAK_RE = /\r\n|[\n\r]/
// Full quota markers anywhere in the text.
const FULL_QUOTA_RE =
  /resets in|remaining|\bresets\b|\bdaily\b|\bweekly\b|\bpro\b|\bteam\b|\benterprise\b|\bcore\b/i
// Labels a trailing partial word may be growing into ("Da"→Daily, "res"→resets).
const QUOTA_LABELS = [
  'daily',
  'weekly',
  'resets',
  'remaining',
  'pro',
  'team',
  'enterprise',
  'core',
  'used'
]
// 13 chars bound the trailing-word probe: a longer run can never be a label
// prefix anyway (labels are all ≤ 12 chars).
const TRAILING_TAIL_CHARS = 13
const TRAILING_WORD_RE = /([A-Za-z]+)$/

function clean(text: string): string {
  return stripPtyAnsiEscapes(text)
}

/** True when the text already carries a quota marker or ends in a partial
 *  word that could still grow into one — the cheap gate for both identity
 *  resolution and tail retention. */
export function chunkMayCarryQuota(text: string): boolean {
  const stripped = clean(text)
  if (FULL_QUOTA_RE.test(stripped)) {
    return true
  }
  const word = TRAILING_WORD_RE.exec(stripped.slice(-TRAILING_TAIL_CHARS))?.[1]?.toLowerCase()
  return (
    word !== undefined && word.length <= 12 && QUOTA_LABELS.some((label) => label.startsWith(word))
  )
}

type SourceEmission = {
  primary?: string
  secondary?: string
}

function isExplicit(window: PoolWindowObservation | undefined): boolean {
  return window !== undefined && window.provenance !== 'summary'
}

function mergeWindows(
  current: PoolWindowObservation | undefined,
  incoming: PoolWindowObservation | undefined
): PoolWindowObservation | undefined {
  if (incoming === undefined) {
    return current
  }
  // An explicit labelled row always beats an unlabelled summary; between equal
  // kinds the later line is the fresher repaint.
  if (current !== undefined && isExplicit(current) && !isExplicit(incoming)) {
    return current
  }
  return incoming
}

// Semantic identity of a parsed window, independent of when it was seen:
// resetsAt is compared as the remaining duration so an identical repaint keeps
// the same signature while a ticking countdown counts as fresh evidence.
function windowSignature(window: PoolWindowObservation, now: number): string {
  const duration = window.resetsAt === null ? '' : String(window.resetsAt - now)
  return [window.usedPercent, window.windowMinutes, window.provenance ?? 'explicit', duration].join(
    '|'
  )
}

export class DevinUsageStreamTracker {
  private readonly pendingBySource = new Map<string, string>()
  private readonly identityBySource = new Map<string, string>()
  private readonly emissionBySource = new Map<string, SourceEmission>()

  /** True once this source holds a quota-looking partial line or has emitted
   *  windows — the point where pane-evidence resolution becomes worthwhile. */
  isTracking(sourceKey: string): boolean {
    return this.pendingBySource.has(sourceKey) || this.emissionBySource.has(sourceKey)
  }

  /** Drops only the buffered trailing partial line for a source (e.g. on PTY
   *  resize) while preserving its verified identity and emitted signatures. */
  clearPending(sourceKey: string): void {
    this.pendingBySource.delete(sourceKey)
  }

  /** Binds the verified source identity (connection + provider session) BEFORE
   *  a chunk is fed. Any transition — unknown→verified, verified→unknown, or a
   *  different connection/session — drops the buffered tail and emitted state
   *  so bytes observed under one identity can never glue onto another's. */
  noteIdentity(sourceKey: string, identity: string | null): void {
    const previous = this.identityBySource.get(sourceKey) ?? null
    if (previous === identity) {
      return
    }
    if (identity === null) {
      this.identityBySource.delete(sourceKey)
    } else {
      this.identityBySource.set(sourceKey, identity)
    }
    this.pendingBySource.delete(sourceKey)
    this.emissionBySource.delete(sourceKey)
  }

  /** Feed one chunk; returns only the windows whose content changed since the
   *  last emission. Identical repaints and replays emit nothing, so a stale
   *  sibling window is never revived by re-sent text. */
  push(sourceKey: string, chunk: string, now: number): DevinUsageStreamHit | null {
    const parts = ((this.pendingBySource.get(sourceKey) ?? '') + chunk).split(LINE_BREAK_RE)
    let pending = parts.pop() ?? ''
    const lines = parts
    if (pending.length > MAX_BUFFERED_CHARS) {
      pending = pending.slice(-MAX_BUFFERED_CHARS)
    }
    // Retain only tails that could still grow into a quota line; arbitrary
    // terminal text never occupies per-source buffers.
    if (pending === '' || !chunkMayCarryQuota(pending)) {
      this.pendingBySource.delete(sourceKey)
    } else {
      this.pendingBySource.set(sourceKey, pending)
    }
    this.evictOverflow()

    let primaryWindow: PoolWindowObservation | undefined
    let secondaryWindow: PoolWindowObservation | undefined
    // The unterminated tail is parsed too: a panel's last line may never see a
    // newline, and a truncated match self-corrects when the line completes.
    for (const rawLine of [...lines, pending]) {
      const line = clean(rawLine)
      if (!line.includes('resets in')) {
        continue
      }
      const parsed: DevinObservedWindows | null = parseDevinUsageOutput(line, now)
      if (!parsed) {
        continue
      }
      primaryWindow = mergeWindows(primaryWindow, parsed.primaryWindow)
      secondaryWindow = mergeWindows(secondaryWindow, parsed.secondaryWindow)
    }
    if (!primaryWindow && !secondaryWindow) {
      return null
    }

    const emission = this.emissionBySource.get(sourceKey) ?? {}
    const next: SourceEmission = { ...emission }
    const hit: DevinUsageStreamHit = {}
    let changed = false

    const reconcile = (
      slot: 'primary' | 'secondary',
      parsed: PoolWindowObservation | undefined
    ): void => {
      if (parsed === undefined) {
        return
      }
      const signature = windowSignature(parsed, now)
      if (emission[slot] === signature) {
        return
      }
      next[slot] = signature
      hit[slot === 'primary' ? 'primaryWindow' : 'secondaryWindow'] = parsed
      changed = true
    }
    reconcile('primary', primaryWindow)
    reconcile('secondary', secondaryWindow)

    if (!changed) {
      return null
    }
    this.emissionBySource.set(sourceKey, next)
    return hit
  }

  private evictOverflow(): void {
    while (this.pendingBySource.size > MAX_TRACKED_SOURCES) {
      const oldest = this.pendingBySource.keys().next().value
      if (oldest === undefined) {
        return
      }
      this.pendingBySource.delete(oldest)
      this.emissionBySource.delete(oldest)
      this.identityBySource.delete(oldest)
    }
    while (this.emissionBySource.size > MAX_TRACKED_SOURCES) {
      const oldest = this.emissionBySource.keys().next().value
      if (oldest === undefined) {
        return
      }
      this.emissionBySource.delete(oldest)
      this.identityBySource.delete(oldest)
    }
    while (this.identityBySource.size > MAX_TRACKED_SOURCES) {
      const oldest = this.identityBySource.keys().next().value
      if (oldest === undefined) {
        return
      }
      this.identityBySource.delete(oldest)
    }
  }
}
