import { afterEach, describe, expect, it } from 'vitest'
import { OrchestrationDb } from '../../db'

// Issue #585: a live background pane can be re-minted to a new `tabId:leafId` while its Run keeps
// the creation-time key. `check` resolves through the live key, so the binding has to follow.

const HANDLE = 'term_mentor'
const FIRST = 'tab_bg:11111111-1111-4111-8111-111111111111'
const REMINTED = 'tab_fg:22222222-2222-4222-8222-222222222222'
const OTHER_PANE = 'tab_other:33333333-3333-4333-8333-333333333333'

describe('rekeyRunCoordinatorPaneKey', () => {
  let db: OrchestrationDb

  afterEach(() => {
    db?.close()
  })

  function autoRun(handle: string | null, paneKey: string) {
    return db.createRun({
      objective: 'pane mailbox',
      coordinatorHandle: handle,
      coordinatorPaneKey: paneKey,
      kind: 'auto_pane'
    })
  }

  it('moves the live Run onto the re-minted pane without a new consumer', () => {
    db = new OrchestrationDb(':memory:')
    const run = autoRun(HANDLE, FIRST)
    const generation = db.getRunRaw(run.id)!.consumer_generation

    const moved = db.rekeyRunCoordinatorPaneKey({ handle: HANDLE, nextPaneKey: REMINTED })

    expect(moved?.id).toBe(run.id)
    expect(db.getRunRaw(run.id)!.coordinator_pane_key).toBe(REMINTED)
    expect(db.getCurrentRunForPane(REMINTED)?.id).toBe(run.id)
    // Same process and delivery consumer, only the pane name moved.
    expect(db.getRunRaw(run.id)!.consumer_generation).toBe(generation)
  })

  it('follows a handle-less renderer Run through the previous pane key', () => {
    db = new OrchestrationDb(':memory:')
    const run = autoRun(null, FIRST)

    // The graph path passes both; the handle names nothing, so the previous key is the link.
    const moved = db.rekeyRunCoordinatorPaneKey({
      handle: 'term_not_bound',
      previousPaneKey: FIRST,
      nextPaneKey: REMINTED
    })

    expect(moved?.id).toBe(run.id)
    expect(db.getRunRaw(run.id)!.coordinator_pane_key).toBe(REMINTED)
  })

  it('refuses when another live Run already owns the new pane', () => {
    db = new OrchestrationDb(':memory:')
    const run = autoRun(HANDLE, FIRST)
    const other = db.createRun({
      objective: 'other owner',
      coordinatorHandle: 'term_other',
      coordinatorPaneKey: REMINTED
    })

    expect(db.rekeyRunCoordinatorPaneKey({ handle: HANDLE, nextPaneKey: REMINTED })).toBeUndefined()
    expect(db.getRunRaw(run.id)!.coordinator_pane_key).toBe(FIRST)
    expect(db.getRunRaw(other.id)!.coordinator_pane_key).toBe(REMINTED)
  })

  it('refuses an ambiguous handle with more than one drifted live Run', () => {
    db = new OrchestrationDb(':memory:')
    const left = autoRun('term_left', FIRST)
    const right = autoRun('term_right', OTHER_PANE)
    // Two live bindings on one handle is the state guessing must not resolve.
    db.db
      .prepare('UPDATE runs SET coordinator_handle = ? WHERE id IN (?, ?)')
      .run(HANDLE, left.id, right.id)

    expect(db.rekeyRunCoordinatorPaneKey({ handle: HANDLE, nextPaneKey: REMINTED })).toBeUndefined()
    expect(db.getRunRaw(left.id)!.coordinator_pane_key).toBe(FIRST)
    expect(db.getRunRaw(right.id)!.coordinator_pane_key).toBe(OTHER_PANE)
  })

  it('does nothing when the binding already matches or the Run is retired', () => {
    db = new OrchestrationDb(':memory:')
    const live = autoRun(HANDLE, FIRST)
    expect(db.rekeyRunCoordinatorPaneKey({ handle: HANDLE, nextPaneKey: FIRST })).toBeUndefined()
    expect(db.getRunRaw(live.id)!.coordinator_pane_key).toBe(FIRST)

    const retired = autoRun('term_gone', OTHER_PANE)
    db.retireUnpromotedAutoPaneRun(retired.id)
    expect(
      db.rekeyRunCoordinatorPaneKey({ handle: 'term_gone', nextPaneKey: REMINTED })
    ).toBeUndefined()
    expect(db.getRunRaw(retired.id)!.coordinator_pane_key).toBeNull()
  })
})
