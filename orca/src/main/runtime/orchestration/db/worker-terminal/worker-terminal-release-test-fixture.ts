import { vi } from 'vitest'
import type { OrchestrationDb } from '../../db'
import type { WorkerTerminalMountedPaneSource } from './worker-terminal-release'

// The rows the three release/takeover/archive suites kept re-writing by hand. They seed by raw SQL
// because the public DB entry points cannot produce these states on demand: `worker-start` only
// writes the initial `owned / not_requested` row, and the interesting cases are rows an *older*
// build left behind (a takeover claim recorded without consulting the surface, a release stuck in
// `retained`, an archive the takeover deleted).

export const HANDLE = 'term_worker'
export const PANE_KEY = 'tab_worker:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
export const COORD_PANE_KEY = 'tab_coord:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

/** The sentence the deployed runtime wrote for a terminal no renderer could adopt. */
export const UNDISCOVERABLE_WARNING = `Terminal ${HANDLE} is running, but Orca could not make it discoverable. Run \`orca terminal focus --terminal ${HANDLE}\` to reveal and focus it.`

/** What a pre-`discovery` writer left: the sentence, and no structured field. */
export function proseOnlySurface(extra: Record<string, unknown> = {}): unknown {
  return terminalEffect({ surface: 'background', warning: UNDISCOVERABLE_WARNING, ...extra })
}

/** What the current writer leaves when no renderer adopted the terminal. */
export function undiscoverableSurface(extra: Record<string, unknown> = {}): unknown {
  return terminalEffect({
    surface: 'background',
    warning: UNDISCOVERABLE_WARNING,
    discovery: {
      discoverable: false,
      reason: 'no_renderer',
      closeCommand: `orca terminal close --terminal ${HANDLE}`
    },
    ...extra
  })
}

export function terminalEffect(extra: Record<string, unknown> = {}): unknown {
  return { kind: 'terminal', role: 'agent', action: 'created', id: HANDLE, ...extra }
}

export type WorkerTerminalRowSeed = {
  dispatchId: string
  /** The recorded creation effects. The column is NOT NULL, so `[]` is "no evidence at all". */
  effects?: unknown[]
  ownershipState?: 'owned' | 'user_owned'
  releaseState?: 'not_requested' | 'retained' | 'requested' | 'releasing' | 'unknown' | 'released'
  retainedReason?: string | null
  workerState?: string
  dispatchStatus?: string
  terminalHandle?: string
  paneKey?: string
  hostScope?: string | null
}

export function resourceIdOf(dispatchId: string): string {
  return `wtr_${dispatchId}`
}

/**
 * Run + Task + dispatch context + Worker row + terminal resource row, in the shape the release
 * stages read. Returns the resource id (`wtr_<dispatch>`), which every case addresses. Defaults are
 * the row `worker-start` itself writes: a disposable terminal nobody asked about.
 */
export function seedWorkerTerminalRow(db: OrchestrationDb, seed: WorkerTerminalRowSeed): string {
  const handle = seed.terminalHandle ?? HANDLE
  const paneKey = seed.paneKey ?? PANE_KEY
  const run = db.createRun({
    objective: 'worker terminal fixture',
    coordinatorHandle: 'term_coord',
    coordinatorPaneKey: COORD_PANE_KEY
  })
  const task = db.createTask({ spec: 'worker terminal fixture', runId: run.id })
  const raw = db.db
  raw
    .prepare(
      `INSERT INTO dispatch_contexts (id, run_id, task_id, contract_version, assignee_handle, assignee_pane_key, process_incarnation, status)
       VALUES (?, ?, ?, 2, ?, ?, 'inc:1', ?)`
    )
    .run(seed.dispatchId, run.id, task.id, handle, paneKey, seed.dispatchStatus ?? 'completed')
  raw
    .prepare(
      `INSERT INTO worker_dispatches (dispatch_id, state, stage, agent_terminal_handle, effects)
       VALUES (?, ?, 'settled', ?, ?)`
    )
    .run(
      seed.dispatchId,
      seed.workerState ?? 'succeeded',
      handle,
      JSON.stringify(seed.effects ?? [])
    )
  const resourceId = resourceIdOf(seed.dispatchId)
  raw
    .prepare(
      `INSERT INTO worker_terminal_resources (
         id, origin_dispatch_id, owner_dispatch_id, worktree_id, terminal_handle, pane_key,
         process_incarnation, host_scope, ownership_state, release_state, retained_reason)
       VALUES (?, ?, ?, 'repo::worktree', ?, ?, 'inc:1', ?, ?, ?, ?)`
    )
    .run(
      resourceId,
      seed.dispatchId,
      seed.dispatchId,
      handle,
      paneKey,
      seed.hostScope === undefined
        ? JSON.stringify({ kind: 'local', hostId: 'local' })
        : seed.hostScope,
      seed.ownershipState ?? 'owned',
      seed.releaseState ?? 'not_requested',
      seed.retainedReason ?? null
    )
  return resourceId
}

/**
 * The row an old, surface-blind takeover claim left behind: `user_owned / retained / user_takeover`,
 * the archive it deleted, and nothing else — the shape 89 rows of the Run behind issue #69 carry in
 * production (issue #69, `i1-takeover-cause` §1.2/§1.3).
 */
export function seedLegacyTakeoverRow(db: OrchestrationDb, seed: WorkerTerminalRowSeed): string {
  return seedWorkerTerminalRow(db, {
    ...seed,
    ownershipState: seed.ownershipState ?? 'user_owned',
    releaseState: seed.releaseState ?? 'retained',
    retainedReason: seed.retainedReason === undefined ? 'user_takeover' : seed.retainedReason
  })
}

/** The liveness-gated pane lookup `OrcaRuntime` offers the request stage, stubbed for a verdict. */
export function mountedPane(paneKey: string | null) {
  return { getLiveTerminalPaneKey: vi.fn((_handle: string) => paneKey) }
}

export type MountedPane = ReturnType<typeof mountedPane> & WorkerTerminalMountedPaneSource
