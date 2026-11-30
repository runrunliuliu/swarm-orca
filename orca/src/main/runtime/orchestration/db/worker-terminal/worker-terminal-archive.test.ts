import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { OrchestrationDb } from '../../db'

const HANDLE = 'term_worker'
const PANE_KEY = 'tab_worker:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

// Issue #69 (R5 nit 3): the label a discounted claim writes mid-release used to outlive the release
// itself, so `worker-list` reported a retention reason for a terminal that was already gone. Both
// settle paths now clear it, and these cases pin that they cannot drift apart again.
describe('settling a release leaves no retention label', () => {
  let db: OrchestrationDb
  let dispatchId: string

  beforeEach(() => {
    db = new OrchestrationDb(':memory:')
    dispatchId = seedReleaseInFlight(db)
  })
  afterEach(() => db.close())

  it('clears the surface label a discounted claim left during the release', () => {
    // What `markWorkerTerminalUserOwned` writes when a claim arrives on a `requested` row: evidence
    // only, ownership and intent untouched. The release then closes the terminal.
    db.markWorkerTerminalUserOwned(PANE_KEY, { claimSource: 'terminal_handle' })
    expect(resource(db)).toMatchObject({
      ownership_state: 'owned',
      release_state: 'requested',
      retained_reason: 'background_surface'
    })

    const settled = db.settleWorkerTerminalRelease(`wtr_${dispatchId}`)

    expect(settled).toMatchObject({ ownership_state: 'released', release_state: 'released' })
    expect(settled.retained_reason).toBeNull()
    expect(resource(db)?.retained_reason).toBeNull()
  })

  it('clears it on the death-certificate path too, so the two settles agree', () => {
    db.markWorkerTerminalUserOwned(PANE_KEY, { claimSource: 'terminal_handle' })
    // The dead path only settles a release whose output was already frozen, so the archive exists.
    db.storeWorkerTerminalArchive({
      dispatchId,
      resourceId: `wtr_${dispatchId}`,
      kind: 'terminal_tail',
      content: 'worker output'
    })
    // `settleDeadWorkerTerminalRelease` reports the release of a worker whose exact process is gone.
    // Same row state in, same empty label out — the behaviour this file's other settle already had.
    expect(
      db.settleDeadWorkerTerminalRelease({
        requestingDispatchId: dispatchId,
        resourceId: `wtr_${dispatchId}`,
        processIncarnation: 'inc:1'
      }).disposition
    ).toBe('released')
    expect(resource(db)?.release_state).toBe('released')
    expect(resource(db)?.retained_reason).toBeNull()
  })

  it('keeps the label on a row it does not settle', () => {
    // The UPDATE is still guarded by the release states it may settle: an explicitly retained row is
    // not released by this call, so its recorded reason must survive it.
    db.revertWorkerTerminalReleaseToRetained(`wtr_${dispatchId}`, 'user_requested')

    const settled = db.settleWorkerTerminalRelease(`wtr_${dispatchId}`)

    expect(settled.release_state).toBe('retained')
    expect(settled.retained_reason).toBe('user_requested')
  })
})

function seedReleaseInFlight(db: OrchestrationDb): string {
  const dispatchId = 'ctx_mid_release'
  const run = db.createRun({
    objective: 'archive settle',
    coordinatorHandle: 'term_coord',
    coordinatorPaneKey: 'tab_coord:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  })
  const task = db.createTask({ spec: 'archive settle', runId: run.id })
  const raw = db.db
  raw
    .prepare(
      `INSERT INTO dispatch_contexts (id, run_id, task_id, contract_version, assignee_handle, assignee_pane_key, process_incarnation, status)
       VALUES (?, ?, ?, 2, ?, ?, 'inc:1', 'completed')`
    )
    .run(dispatchId, run.id, task.id, HANDLE, PANE_KEY)
  raw
    .prepare(
      `INSERT INTO worker_dispatches (dispatch_id, state, stage, agent_terminal_handle, effects)
       VALUES (?, 'succeeded', 'settled', ?, ?)`
    )
    .run(
      dispatchId,
      HANDLE,
      JSON.stringify([
        {
          kind: 'terminal',
          role: 'agent',
          action: 'created',
          id: HANDLE,
          surface: 'background',
          discovery: { discoverable: false, reason: 'no_renderer' }
        }
      ])
    )
  raw
    .prepare(
      `INSERT INTO worker_terminal_resources (
         id, origin_dispatch_id, owner_dispatch_id, worktree_id, terminal_handle, pane_key,
         process_incarnation, ownership_state, release_state, retained_reason)
       VALUES (?, ?, ?, 'repo::worktree', ?, ?, 'inc:1', 'owned', 'requested', NULL)`
    )
    .run(`wtr_${dispatchId}`, dispatchId, dispatchId, HANDLE, PANE_KEY)
  return dispatchId
}

function resource(db: OrchestrationDb) {
  return db.getWorkerTerminalResource('wtr_ctx_mid_release')
}
