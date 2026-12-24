import { useSyncExternalStore } from 'react'
import type { TuiAgent } from '../../../shared/tui-agent'
import type { MentoredLaunchLayout } from './swarm-launch-prompt'

/**
 * Renderer-side record of one Mentored launch (issue #389, M2).
 *
 * M1 (`mentor-pair-launch.ts`) creates the pair entirely in the renderer: a
 * lightweight orchestration Run, a Worker TUI and a Mentor TUI. Nothing in the
 * runtime tags that Run as "mentored", so the collaboration bar, the failure
 * degrade path and the deliver gate all read this one store instead of
 * re-deriving the pairing from terminal titles or mailbox contents.
 *
 * Why a module store and not an app-store slice: the record is launch-scoped UI
 * state (like the codex restart notice), read by one bar and two deliver hosts,
 * and it must not enter persistence or the leak-tested store cascades. Records
 * are keyed by worktreeId; a worktree removal drops its record through
 * `dropMentoredPairsForWorktrees`, wired next to the other per-worktree purges.
 */

export type MentoredPairStatus =
  /** Run/mentor setup still in flight; the Worker pane exists. */
  | 'launching'
  /** Both panes are up and the Worker prompt was delivered. */
  | 'active'
  /** Worker (and maybe a half-open Mentor surface) survived, Mentor did not. */
  | 'mentor-failed'
  /** User chose single-agent continuation; the record is gone. */
  | 'degraded'
  /** Mentor was released; the record is gone. */
  | 'released'

export type MentoredPairFailure =
  | 'worker-terminal'
  | 'run-create'
  | 'mentor-launch'
  | 'mentor-terminal'
  | 'mentor-prompt'
  /** Catch-all for an escaped exception outside the named stages (issue #502). */
  | 'launch-error'

/** Everything a Mentor retry needs that the post-create args no longer carry. */
export type MentoredPairRetryContext = {
  objective: string
  workerAgent: TuiAgent
  primaryTabId: string | null
  startupTerminalTabId?: string
  backendSpawned: boolean
  issueUrl: string | null
  repoPath: string | null
  baseRef: string | null
  note: string
}

export type MentoredPairRecord = {
  worktreeId: string
  runId: string | null
  workerHandle: string | null
  mentorHandle: string | null
  /** ptyId of the Worker pane, for prompt delivery on retry/degrade. */
  workerPtyId: string | null
  workerTabId: string | null
  /** Renderer tab id of the Mentor surface; null for host-published launches. */
  mentorTabId: string | null
  mentorSurfaceRemote: boolean
  workerAgent: TuiAgent
  mentorAgent: TuiAgent
  mentorModel?: string | null
  layout: MentoredLaunchLayout
  status: MentoredPairStatus
  failure?: MentoredPairFailure
  /** True once the Worker received either its Mentored prompt or the degraded
   *  single-agent prompt — the flag that keeps retry/degrade from double-pasting. */
  workerPromptDelivered: boolean
  retry: MentoredPairRetryContext
  createdAt: number
}

type MentoredPairState = {
  pairs: ReadonlyMap<string, MentoredPairRecord>
}

let state: MentoredPairState = { pairs: new Map() }
const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of listeners) {
    listener()
  }
}

function setPairs(pairs: Map<string, MentoredPairRecord>): void {
  state = { pairs }
  emit()
}

export function subscribeMentoredPairs(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function getMentoredPairsSnapshot(): MentoredPairState {
  return state
}

export function getMentoredPair(worktreeId: string): MentoredPairRecord | undefined {
  return state.pairs.get(worktreeId)
}

/** Records still worth showing or acting on. `released`/`degraded` records are
 *  removed at write time, so this is every live pair. */
export function listLiveMentoredPairs(): MentoredPairRecord[] {
  return [...state.pairs.values()]
}

export function upsertMentoredPair(record: MentoredPairRecord): void {
  const pairs = new Map(state.pairs)
  pairs.set(record.worktreeId, record)
  setPairs(pairs)
}

export function patchMentoredPair(
  worktreeId: string,
  patch: Partial<MentoredPairRecord>
): MentoredPairRecord | null {
  const current = state.pairs.get(worktreeId)
  if (!current) {
    return null
  }
  const next = { ...current, ...patch }
  upsertMentoredPair(next)
  return next
}

/** Terminal states remove the record: the bar hides and the deliver gate stops
 *  seeing a Mentor that no longer exists. */
export function removeMentoredPair(worktreeId: string): void {
  if (!state.pairs.has(worktreeId)) {
    return
  }
  const pairs = new Map(state.pairs)
  pairs.delete(worktreeId)
  setPairs(pairs)
}

/** Worktree removal must not leave a pair record pointing at a dead workspace. */
export function dropMentoredPairsForWorktrees(worktreeIds: readonly string[]): void {
  const doomed = new Set(worktreeIds)
  const pairs = new Map(state.pairs)
  let changed = false
  for (const id of doomed) {
    changed = pairs.delete(id) || changed
  }
  if (changed) {
    setPairs(pairs)
  }
}

export function useMentoredPair(worktreeId: string | null | undefined): MentoredPairRecord | null {
  return useSyncExternalStore(subscribeMentoredPairs, () =>
    worktreeId ? (state.pairs.get(worktreeId) ?? null) : null
  )
}

export function useMentoredPairs(): ReadonlyMap<string, MentoredPairRecord> {
  return useSyncExternalStore(subscribeMentoredPairs, () => state.pairs)
}

/** Test-only reset; the store is module state and suites run in one process. */
export function _resetMentoredPairsForTest(): void {
  setPairs(new Map())
}
