import { afterEach, describe, expect, it } from 'vitest'
import { OrchestrationDb } from '../../db'
import { OrchestrationError } from '../../orchestration-error'

// Issue #237 Phase 2: `auto_pane` Runs are pane mailbox addresses, not work. They hide from
// run-list until a Task or Dispatch promotes them, retire when their pane is explicitly destroyed
// or a new binding supersedes them, and refuse sends once retired.

const PANE_KEY = 'tab_agent:33333333-3333-4333-8333-333333333333'
const HANDLE = 'term_agent'

function createAutoRun(db: OrchestrationDb, paneKey = PANE_KEY, handle = HANDLE) {
  return db.createRun({
    objective: 'auto pane mailbox',
    coordinatorHandle: handle,
    coordinatorPaneKey: paneKey,
    kind: 'auto_pane'
  })
}

describe('retireUnpromotedAutoPaneRun', () => {
  let db: OrchestrationDb

  afterEach(() => {
    db?.close()
  })

  it('retires an unpromoted auto_pane run: stamps retired_at and performs the unbind', () => {
    db = new OrchestrationDb(':memory:')
    const run = createAutoRun(db)
    const generation = db.getRunRaw(run.id)!.consumer_generation

    expect(db.retireUnpromotedAutoPaneRun(run.id)).toBe(true)

    const retired = db.getRunRaw(run.id)!
    expect(retired.retired_at).not.toBeNull()
    expect(retired.coordinator_handle).toBeNull()
    expect(retired.coordinator_pane_key).toBeNull()
    expect(retired.consumer_generation).toBe(generation + 1)
    // Idempotent: a second call finds nothing left to retire.
    expect(db.retireUnpromotedAutoPaneRun(run.id)).toBe(false)
  })

  it('refuses manual runs, promoted auto runs and unknown ids', () => {
    db = new OrchestrationDb(':memory:')
    const manual = db.createRun({
      objective: 'manual',
      coordinatorHandle: HANDLE,
      coordinatorPaneKey: PANE_KEY
    })
    const promoted = createAutoRun(db, 'tab_promoted:55555555-5555-4555-8555-555555555555')
    db.createTask({ runId: promoted.id, spec: 'real work' })

    expect(db.retireUnpromotedAutoPaneRun(manual.id)).toBe(false)
    expect(db.retireUnpromotedAutoPaneRun(promoted.id)).toBe(false)
    expect(db.retireUnpromotedAutoPaneRun('run_missing')).toBe(false)
    expect(db.getRunRaw(manual.id)!.retired_at).toBeNull()
    expect(db.getRunRaw(manual.id)!.coordinator_pane_key).toBe(PANE_KEY)
  })

  it('routes unread direct mail into the run mailbox before unbinding, like a rebind does', () => {
    db = new OrchestrationDb(':memory:')
    const run = createAutoRun(db)
    db.insertMessage({ from: 'term_a', to: HANDLE, subject: 'hi', body: '', runId: run.id })

    db.retireUnpromotedAutoPaneRun(run.id)

    const rows = db.db.prepare('SELECT to_handle FROM messages WHERE run_id = ?').all(run.id) as {
      to_handle: string
    }[]
    expect(rows.map((row) => row.to_handle)).toEqual([`run:${run.id}`])
  })
})

describe('auto_pane run listing and routing', () => {
  let db: OrchestrationDb

  afterEach(() => {
    db?.close()
  })

  it('hides unpromoted auto runs from listRuns, shows manual and promoted ones', () => {
    db = new OrchestrationDb(':memory:')
    const manual = db.createRun({
      objective: 'manual',
      coordinatorHandle: null,
      coordinatorPaneKey: null
    })
    const hidden = createAutoRun(db)
    const promoted = createAutoRun(db, 'tab_promoted:55555555-5555-4555-8555-555555555555')
    db.createTask({ runId: promoted.id, spec: 'real work' })

    const listed = db.listRuns().runs.map((run) => run.id)
    expect(listed).toContain(manual.id)
    expect(listed).toContain(promoted.id)
    expect(listed).not.toContain(hidden.id)

    // The paginated path applies the same predicate.
    const page = db.listRuns({ limit: 100 }).runs.map((run) => run.id)
    expect(page).toEqual(listed)
  })

  it('keeps a retired auto run out of listRuns even if work is attached later', () => {
    db = new OrchestrationDb(':memory:')
    const run = createAutoRun(db)
    db.retireUnpromotedAutoPaneRun(run.id)
    db.createTask({ runId: run.id, spec: 'late work' })

    expect(db.listRuns().runs.map((row) => row.id)).not.toContain(run.id)
  })

  it('drops a retired run from the historical mailbox-owner fallback', () => {
    db = new OrchestrationDb(':memory:')
    const run = createAutoRun(db)
    expect(db.getRunMailboxOwnerIdsForHandle(HANDLE)).toContain(run.id)

    db.retireUnpromotedAutoPaneRun(run.id)

    expect(db.getRunMailboxOwnerIdsForHandle(HANDLE)).not.toContain(run.id)
  })

  it('retires the superseded auto run when the pane binds another Run', () => {
    db = new OrchestrationDb(':memory:')
    const auto = createAutoRun(db)

    const manual = db.createRun({
      objective: 'manual takeover',
      coordinatorHandle: HANDLE,
      coordinatorPaneKey: PANE_KEY
    })

    expect(db.getRunRaw(auto.id)!.retired_at).not.toBeNull()
    expect(db.getCurrentRunForPane(PANE_KEY)?.id).toBe(manual.id)
  })

  it('refuses to bind a retired run', () => {
    db = new OrchestrationDb(':memory:')
    const run = createAutoRun(db)
    db.retireUnpromotedAutoPaneRun(run.id)

    expect(() =>
      db.bindRun({
        runId: run.id,
        coordinatorHandle: 'term_new',
        coordinatorPaneKey: 'tab_new:66666666-6666-4666-8666-666666666666'
      })
    ).toThrowError(OrchestrationError)
    try {
      db.bindRun({
        runId: run.id,
        coordinatorHandle: 'term_new',
        coordinatorPaneKey: 'tab_new:66666666-6666-4666-8666-666666666666'
      })
      expect.unreachable('bindRun should refuse a retired run')
    } catch (error) {
      expect((error as OrchestrationError).code).toBe('run_retired')
    }
  })
})
