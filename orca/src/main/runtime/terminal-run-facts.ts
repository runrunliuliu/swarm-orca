import {
  spawnCommitBindingOrigin,
  type PtySpawnCommitOrigin
} from '../persistence/loading-store/pty-binding-span'
import { isTerminalQueryReply } from '../../shared/terminal-query-reply'
import type { TerminalInputKind } from '../../shared/terminal-input-kind'

export type TerminalRunFacts = {
  /** This process was started for its pane, not reattached, adopted or cold-restored. */
  freshSpawn: boolean
  /** When input first drove this process, from any client or driver; null if none has. */
  firstUserInputAt: number | null
}

// Why: a paired client's xterm answers focus changes (CSI I / CSI O) through input that carries no
// provenance; the desktop renderer already excludes them via xterm's user-input signal.
// oxlint-disable-next-line no-control-regex -- focus reports are ESC-framed sequences by definition.
const TERMINAL_FOCUS_REPORTS_ONLY_RE = new RegExp('^(?:\\u001b\\[[IO])+$')

/** Input with no provenance that no person typed: a whole terminal reply or only focus reports. */
function isUntypedTerminalInput(payload: string): boolean {
  return isTerminalQueryReply(payload) || TERMINAL_FOCUS_REPORTS_ONLY_RE.test(payload)
}

export type TerminalSpawnCommit = Parameters<typeof spawnCommitBindingOrigin>[0] & {
  id: string
  incarnationId?: string
  coldRestore?: object
}

/** A cold restore starts a new process for a pane that had one, so it is never fresh. */
type TerminalRunSpawnOrigin = PtySpawnCommitOrigin | 'cold-restore'

type TerminalRunRecord = {
  incarnationId: string | null
  spawnOrigin: TerminalRunSpawnOrigin
  firstUserInputAt: number | null
  inputSequence: number
  lastInputAt: number | null
  /** Last `driving`-kind input only; `launch` bytes (startup commands, drafts)
   *  never count as a person touching the run. */
  lastDrivingInputAt: number | null
  observedSince: number
  /** A placeholder planted by controller-inventory adoption, not a real spawn
   *  commit; a later real commit for the same incarnation still replaces it. */
  plantedByAdoption: boolean
}

/** Main's per-process facts about one PTY run, keyed by the incarnation they describe. */
export class TerminalRunFactsRegister {
  private readonly runsByPtyId = new Map<string, TerminalRunRecord>()

  /** Once per process: a re-registration of the same incarnation keeps its facts. Without an
   *  incarnation a commit cannot be told from a new process, so it starts clean. */
  recordSpawnCommit(commit: TerminalSpawnCommit, expectedSourceBinding?: unknown): void {
    const incarnationId = commit.incarnationId ?? null
    const existing = this.runsByPtyId.get(commit.id)
    if (
      incarnationId !== null &&
      existing?.incarnationId === incarnationId &&
      !existing.plantedByAdoption
    ) {
      return
    }
    const origin = spawnCommitBindingOrigin(commit, expectedSourceBinding)
    this.runsByPtyId.set(commit.id, {
      incarnationId,
      spawnOrigin: origin === 'spawn' && commit.coldRestore !== undefined ? 'cold-restore' : origin,
      firstUserInputAt: null,
      inputSequence: 0,
      lastInputAt: null,
      lastDrivingInputAt: null,
      observedSince: Date.now(),
      plantedByAdoption: false
    })
  }

  /** Controller-inventory adoption meets a live PTY main never saw committed.
   *  Without a record its later driving input would be dropped, so adoption
   *  plants a `reattach`-origin record — but only when none exists: an existing
   *  record's facts and incarnation always win. */
  ensureRunFacts(ptyId: string, incarnationId: string | null): void {
    if (this.runsByPtyId.has(ptyId)) {
      return
    }
    this.runsByPtyId.set(ptyId, {
      incarnationId,
      spawnOrigin: 'reattach',
      firstUserInputAt: null,
      inputSequence: 0,
      lastInputAt: null,
      lastDrivingInputAt: null,
      observedSince: Date.now(),
      plantedByAdoption: true
    })
  }

  /** The one record point both write funnels call just before the provider write, because input
   *  such as `exit` can end the process before the write returns. The payload check backs up a
   *  writer that labels a reply or focus report as driving. */
  recordInput(ptyId: string, inputKind: TerminalInputKind, data: string, now = Date.now()): void {
    if (inputKind === 'query-reply' || isUntypedTerminalInput(data)) {
      return
    }
    const run = this.runsByPtyId.get(ptyId)
    if (run) {
      run.inputSequence += 1
      run.lastInputAt = now
      if (inputKind === 'driving') {
        run.lastDrivingInputAt = now
        if (run.firstUserInputAt === null) {
          run.firstUserInputAt = now
        }
      }
    }
  }

  /** Latest person/driver input observed for this PTY, or null. Deliberately
   *  not incarnation-fenced: a stale timestamp only widens the manual-activity
   *  window, which is the safe direction for quota admission. */
  readLastDrivingInputAt(ptyId: string): number | null | undefined {
    return this.runsByPtyId.get(ptyId)?.lastDrivingInputAt
  }

  /** No input history is claimed for an adopted process or an unknown incarnation. */
  readInputFence(ptyId: string, incarnationId: string | null | undefined) {
    const run = this.runsByPtyId.get(ptyId)
    if (!run || !incarnationId || run.incarnationId !== incarnationId) {
      return null
    }
    return {
      sequence: run.inputSequence,
      lastInputAt: run.lastInputAt,
      observedSince: run.observedSince,
      complete: run.spawnOrigin === 'spawn' || run.spawnOrigin === 'split'
    }
  }

  /** A run main never saw committed reads as not fresh, which keeps today's close-on-exit. */
  read(ptyId: string, incarnationId: string | null | undefined): TerminalRunFacts {
    const run = this.runsByPtyId.get(ptyId)
    if (!run || (run.incarnationId && incarnationId && run.incarnationId !== incarnationId)) {
      return { freshSpawn: false, firstUserInputAt: null }
    }
    return {
      freshSpawn: run.spawnOrigin === 'spawn' || run.spawnOrigin === 'split',
      firstUserInputAt: run.firstUserInputAt
    }
  }

  delete(ptyId: string): void {
    this.runsByPtyId.delete(ptyId)
  }
}
