import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { OrchestrationDb } from '../../db'

const PANE_KEY = 'tab_worker:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const HANDLE = 'term_worker'
const UNDISCOVERABLE_WARNING = `Terminal ${HANDLE} is running, but Orca could not make it discoverable.`

// Real user input is the only writer of `user_owned`, and `user_owned` is the state
// `worker-release` may never close. Issue #69: a claim was recorded for a terminal `worker-start`
// never managed to put in a tab, so a settled background surface was reported as `user_takeover`
// and could never be released — the strict Run could not retire.
//
// The remedy is not "ignore claims on that surface": a user who adopts the terminal after the fact
// (`orca terminal focus`, then typing) produces a claim that IS a takeover, and discarding it closed
// the pane they were typing in. So the claim's own provenance decides (R2 必改 1).
describe('worker terminal takeover claims', () => {
  let db: OrchestrationDb

  beforeEach(() => {
    db = new OrchestrationDb(':memory:')
  })
  afterEach(() => db.close())

  function seedDispatch(options: {
    dispatchId: string
    effects: unknown[]
    releaseState?: 'not_requested' | 'requested' | 'retained'
    retainedReason?: string | null
    workerState?: string
  }): void {
    const run = db.createRun({
      objective: 'takeover',
      coordinatorHandle: 'term_coord',
      coordinatorPaneKey: 'tab_coord:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    })
    const task = db.createTask({ spec: 'takeover', runId: run.id })
    const raw = db.db
    raw
      .prepare(
        `INSERT INTO dispatch_contexts (id, run_id, task_id, contract_version, assignee_handle, assignee_pane_key, process_incarnation, status)
         VALUES (?, ?, ?, 2, ?, ?, 'inc:1', 'completed')`
      )
      .run(options.dispatchId, run.id, task.id, HANDLE, PANE_KEY)
    raw
      .prepare(
        `INSERT INTO worker_dispatches (dispatch_id, state, stage, agent_terminal_handle, effects)
         VALUES (?, ?, 'settled', ?, ?)`
      )
      .run(
        options.dispatchId,
        options.workerState ?? 'succeeded',
        HANDLE,
        JSON.stringify(options.effects)
      )
    raw
      .prepare(
        `INSERT INTO worker_terminal_resources (
           id, origin_dispatch_id, owner_dispatch_id, worktree_id, terminal_handle, pane_key,
           process_incarnation, ownership_state, release_state, retained_reason)
         VALUES (?, ?, ?, 'repo::worktree', ?, ?, 'inc:1', 'owned', ?, ?)`
      )
      .run(
        `wtr_${options.dispatchId}`,
        options.dispatchId,
        options.dispatchId,
        HANDLE,
        PANE_KEY,
        options.releaseState ?? 'not_requested',
        options.retainedReason ?? null
      )
  }

  function effect(extra: Record<string, unknown> = {}): unknown[] {
    return [{ kind: 'terminal', role: 'agent', action: 'created', id: HANDLE, ...extra }]
  }

  function undiscoverableEffect(): unknown[] {
    return effect({
      surface: 'background',
      warning: UNDISCOVERABLE_WARNING,
      discovery: { discoverable: false, reason: 'no_renderer' }
    })
  }

  function ownerResource(dispatchId: string) {
    return db.getWorkerTerminalResourceByOwner(dispatchId)!
  }

  it('discounts a claim addressed only by the public terminal handle', () => {
    seedDispatch({ dispatchId: 'ctx_background', effects: undiscoverableEffect() })

    expect(db.markWorkerTerminalUserOwned(PANE_KEY, { claimSource: 'terminal_handle' })).toBe(0)

    // Release authority is intact: this is what lets the settled background surface be closed, and
    // the surface fact is kept on the row as evidence instead of being read as a takeover.
    expect(ownerResource('ctx_background')).toMatchObject({
      ownership_state: 'owned',
      release_state: 'not_requested',
      retained_reason: 'background_surface'
    })
  })

  it('honours a mounted-pane claim and keeps the surface fact in the row label', () => {
    seedDispatch({ dispatchId: 'ctx_adopted', effects: undiscoverableEffect() })

    // R2 必改 2a: the user ran `orca terminal focus` on the terminal `worker-start` could not make
    // discoverable, then typed. The renderer named the pane, so it is a takeover, not a surface.
    expect(db.markWorkerTerminalUserOwned(PANE_KEY, { claimSource: 'renderer_pane' })).toBe(1)

    expect(ownerResource('ctx_adopted')).toMatchObject({
      ownership_state: 'user_owned',
      release_state: 'retained',
      // Both facts, so no receipt has to choose between "a human is typing" and "no tab ever had it".
      retained_reason: 'user_takeover_adopted'
    })
  })

  it('still honours a claim on a terminal the renderer actually presented', () => {
    seedDispatch({ dispatchId: 'ctx_visible', effects: effect({ surface: 'visible' }) })
    db.storeWorkerTerminalArchive({
      dispatchId: 'ctx_visible',
      resourceId: ownerResource('ctx_visible').id,
      kind: 'terminal_tail',
      content: 'tail'
    })

    expect(db.markWorkerTerminalUserOwned(PANE_KEY, { claimSource: 'renderer_pane' })).toBe(1)

    expect(ownerResource('ctx_visible')).toMatchObject({
      ownership_state: 'user_owned',
      release_state: 'retained',
      retained_reason: 'user_takeover'
    })
    // A real takeover keeps its output: the archive survives the fence.
    expect(db.getWorkerTerminalArchive('ctx_visible')).toBeFalsy()
  })

  it('keeps the ordinary off-screen spawn fenced — a phone or a desktop can drive it', () => {
    seedDispatch({ dispatchId: 'ctx_offscreen', effects: effect({ surface: 'background' }) })

    expect(db.markWorkerTerminalUserOwned(PANE_KEY, { claimSource: 'terminal_handle' })).toBe(1)
    expect(ownerResource('ctx_offscreen').ownership_state).toBe('user_owned')
  })

  it('keeps a worker with no recorded effect list fenced', () => {
    seedDispatch({ dispatchId: 'ctx_legacy', effects: [] })

    expect(db.markWorkerTerminalUserOwned(PANE_KEY, { claimSource: 'terminal_handle' })).toBe(1)
    expect(ownerResource('ctx_legacy').ownership_state).toBe('user_owned')
  })

  it('keeps a pre-discovery row discounted when the claim names only the terminal handle', () => {
    // The 89 rows the Run behind issue #69 left behind carry the reveal warning but no `discovery`
    // object, so they still read as a surface no pane hosted — that is what lets the request-stage
    // correction re-open their close instead of fencing them forever.
    seedDispatch({
      dispatchId: 'ctx_pre_discovery',
      effects: effect({ surface: 'background', warning: UNDISCOVERABLE_WARNING })
    })

    expect(db.markWorkerTerminalUserOwned(PANE_KEY, { claimSource: 'terminal_handle' })).toBe(0)
    expect(ownerResource('ctx_pre_discovery')).toMatchObject({
      ownership_state: 'owned',
      retained_reason: 'background_surface'
    })
  })

  it('honours a mounted-pane claim on a pre-discovery row as well', () => {
    // The adopt-then-type path is not restricted to rows created by the build that records
    // `discovery`: the renderer's pane key is first-hand evidence either way (R2 必改 2a).
    seedDispatch({
      dispatchId: 'ctx_legacy_adopted',
      effects: effect({ surface: 'background', warning: UNDISCOVERABLE_WARNING })
    })

    expect(db.markWorkerTerminalUserOwned(PANE_KEY, { claimSource: 'renderer_pane' })).toBe(1)
    expect(ownerResource('ctx_legacy_adopted')).toMatchObject({
      ownership_state: 'user_owned',
      retained_reason: 'user_takeover_adopted'
    })
  })

  it('matches by leaf when the tab half was re-minted', () => {
    seedDispatch({ dispatchId: 'ctx_reminted', effects: effect({ surface: 'visible' }) })

    expect(
      db.markWorkerTerminalUserOwned('tab_broken_out:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb')
    ).toBe(1)
    expect(ownerResource('ctx_reminted').ownership_state).toBe('user_owned')
  })

  it('never rewrites an explicit retention into surface evidence', () => {
    seedDispatch({
      dispatchId: 'ctx_requested',
      effects: undiscoverableEffect(),
      releaseState: 'retained',
      retainedReason: 'user_requested'
    })

    expect(db.markWorkerTerminalUserOwned(PANE_KEY, { claimSource: 'terminal_handle' })).toBe(0)

    expect(ownerResource('ctx_requested')).toMatchObject({
      ownership_state: 'owned',
      release_state: 'retained',
      retained_reason: 'user_requested'
    })
  })

  it('records a discounted claim on a row whose release is already in flight', () => {
    // R2 §4.3: the surface note used to be skipped silently unless the row was untouched, so a claim
    // that arrived during a release left no trace at all and the receipt could not say why nothing
    // was closed. The evidence is now written; an in-flight release keeps its own state.
    seedDispatch({
      dispatchId: 'ctx_in_flight',
      effects: undiscoverableEffect(),
      releaseState: 'requested'
    })

    expect(db.markWorkerTerminalUserOwned(PANE_KEY, { claimSource: 'terminal_handle' })).toBe(0)

    expect(ownerResource('ctx_in_flight')).toMatchObject({
      ownership_state: 'owned',
      release_state: 'requested',
      retained_reason: 'background_surface'
    })
  })

  it('leaves a stopping Dispatch alone', () => {
    seedDispatch({ dispatchId: 'ctx_stopping', effects: effect({ surface: 'visible' }) })
    db.db
      .prepare("UPDATE worker_dispatches SET state = 'stopping' WHERE dispatch_id = ?")
      .run('ctx_stopping')

    expect(db.markWorkerTerminalUserOwned(PANE_KEY, { claimSource: 'renderer_pane' })).toBe(0)
    expect(ownerResource('ctx_stopping').ownership_state).toBe('owned')
  })
})
