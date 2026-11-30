import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { OrchestrationDb } from '../../db'
import {
  PANE_KEY,
  proseOnlySurface,
  resourceIdOf,
  seedWorkerTerminalRow,
  terminalEffect,
  undiscoverableSurface
} from './worker-terminal-release-test-fixture'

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

  function seed(dispatchId: string, effects: unknown[], releaseState?: 'retained'): void {
    seedWorkerTerminalRow(db, {
      dispatchId,
      effects,
      ...(releaseState ? { releaseState } : {})
    })
  }

  function ownerResource(dispatchId: string) {
    return db.getWorkerTerminalResourceByOwner(dispatchId)!
  }

  it('discounts a claim addressed only by the public terminal handle', () => {
    seed('ctx_background', [undiscoverableSurface()])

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
    seed('ctx_adopted', [undiscoverableSurface()])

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
    seed('ctx_visible', [terminalEffect({ surface: 'visible' })])
    db.storeWorkerTerminalArchive({
      dispatchId: 'ctx_visible',
      resourceId: resourceIdOf('ctx_visible'),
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

  it.each([
    ['an off-screen spawn', [terminalEffect({ surface: 'background' })]],
    ['no recorded effect list', []]
  ])('keeps %s fenced — a phone or a desktop can drive it', (_label, effects) => {
    seed('ctx_fenced', effects)

    expect(db.markWorkerTerminalUserOwned(PANE_KEY, { claimSource: 'terminal_handle' })).toBe(1)
    expect(ownerResource('ctx_fenced').ownership_state).toBe('user_owned')
  })

  it('keeps a pre-discovery row discounted when the claim names only the terminal handle', () => {
    // The 89 rows the Run behind issue #69 left behind carry the reveal warning but no `discovery`
    // object, so they still read as a surface no pane hosted — that is what lets the request-stage
    // correction re-open their close instead of fencing them forever.
    seed('ctx_pre_discovery', [proseOnlySurface()])

    expect(db.markWorkerTerminalUserOwned(PANE_KEY, { claimSource: 'terminal_handle' })).toBe(0)
    expect(ownerResource('ctx_pre_discovery')).toMatchObject({
      ownership_state: 'owned',
      retained_reason: 'background_surface'
    })
  })

  it('honours a mounted-pane claim on a pre-discovery row as well', () => {
    // The adopt-then-type path is not restricted to rows created by the build that records
    // `discovery`: the renderer's pane key is first-hand evidence either way (R2 必改 2a).
    seed('ctx_legacy_adopted', [proseOnlySurface()])

    expect(db.markWorkerTerminalUserOwned(PANE_KEY, { claimSource: 'renderer_pane' })).toBe(1)
    expect(ownerResource('ctx_legacy_adopted')).toMatchObject({
      ownership_state: 'user_owned',
      retained_reason: 'user_takeover_adopted'
    })
  })

  it('matches by leaf when the tab half was re-minted', () => {
    seed('ctx_reminted', [terminalEffect({ surface: 'visible' })])

    expect(
      db.markWorkerTerminalUserOwned('tab_broken_out:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb')
    ).toBe(1)
    expect(ownerResource('ctx_reminted').ownership_state).toBe('user_owned')
  })

  it('never rewrites an explicit retention into surface evidence', () => {
    seedWorkerTerminalRow(db, {
      dispatchId: 'ctx_requested',
      effects: [undiscoverableSurface()],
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
    seedWorkerTerminalRow(db, {
      dispatchId: 'ctx_in_flight',
      effects: [undiscoverableSurface()],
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
    seed('ctx_stopping', [terminalEffect({ surface: 'visible' })])
    db.db
      .prepare("UPDATE worker_dispatches SET state = 'stopping' WHERE dispatch_id = ?")
      .run('ctx_stopping')

    expect(db.markWorkerTerminalUserOwned(PANE_KEY, { claimSource: 'renderer_pane' })).toBe(0)
    expect(ownerResource('ctx_stopping').ownership_state).toBe('owned')
  })
})
