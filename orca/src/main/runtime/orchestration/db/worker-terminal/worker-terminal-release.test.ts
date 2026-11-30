import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { OrchestrationDb } from '../../db'
import type { WorkerTerminalMountedPaneSource } from './worker-terminal-release'

const HANDLE = 'term_0cca6e6e-ef29-4815-81f2-2ce88efd6869'
const PANE_KEY = '0e5d827d-1315-4990-97a6-79573acca284:739a18b0-501d-41f3-98e7-59959ac0350a'

// The warning the deployed runtime wrote into `worker_dispatches.effects` for every worker of the
// Run that filed issue #69 (`i1-takeover-cause` §1.3).
const UNDISCOVERABLE_WARNING =
  `Terminal ${HANDLE} is running, but Orca could not make it discoverable. ` +
  `Run \`orca terminal focus --terminal ${HANDLE}\` to reveal and focus it.`

// The exact shape of the 89 rows the old writer left behind: a settled Dispatch, a background
// terminal Orca never made discoverable, and a takeover claim recorded against it anyway. Request
// used to stop at `retained/user_takeover` for these, so `release_state` never reached `requested`
// and the terminal could never be closed (issue #69).
describe('requestWorkerTerminalRelease on a recorded takeover claim', () => {
  let db: OrchestrationDb

  beforeEach(() => {
    db = new OrchestrationDb(':memory:')
  })
  afterEach(() => db.close())

  function seed(options: {
    dispatchId: string
    effects?: unknown[] | null
    ownershipState?: 'owned' | 'user_owned'
    releaseState?: 'not_requested' | 'retained' | 'requested' | 'releasing' | 'unknown' | 'released'
    retainedReason?: string | null
    workerState?: string
    dispatchStatus?: string
  }): void {
    const run = db.createRun({
      objective: 'release',
      coordinatorHandle: 'term_coord',
      coordinatorPaneKey: 'tab_coord:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    })
    const task = db.createTask({ spec: 'release', runId: run.id })
    const raw = db.db
    raw
      .prepare(
        `INSERT INTO dispatch_contexts (id, run_id, task_id, contract_version, assignee_handle, assignee_pane_key, process_incarnation, status)
         VALUES (?, ?, ?, 2, ?, ?, 'inc:1', ?)`
      )
      .run(
        options.dispatchId,
        run.id,
        task.id,
        HANDLE,
        PANE_KEY,
        options.dispatchStatus ?? 'completed'
      )
    raw
      .prepare(
        `INSERT INTO worker_dispatches (dispatch_id, state, stage, agent_terminal_handle, effects)
         VALUES (?, ?, 'settled', ?, ?)`
      )
      .run(
        options.dispatchId,
        options.workerState ?? 'succeeded',
        HANDLE,
        JSON.stringify(options.effects ?? [])
      )
    raw
      .prepare(
        `INSERT INTO worker_terminal_resources (
           id, origin_dispatch_id, owner_dispatch_id, worktree_id, terminal_handle, pane_key,
           process_incarnation, host_scope, ownership_state, release_state, retained_reason)
         VALUES (?, ?, ?, 'repo::worktree', ?, ?, 'inc:1', ?, ?, ?, ?)`
      )
      .run(
        `wtr_${options.dispatchId}`,
        options.dispatchId,
        options.dispatchId,
        HANDLE,
        PANE_KEY,
        JSON.stringify({ kind: 'local', hostId: 'local' }),
        options.ownershipState ?? 'user_owned',
        options.releaseState ?? 'retained',
        options.retainedReason === undefined ? 'user_takeover' : options.retainedReason
      )
  }

  function effect(extra: Record<string, unknown> = {}): unknown[] {
    return [{ kind: 'terminal', role: 'agent', action: 'created', id: HANDLE, ...extra }]
  }

  function resource(dispatchId: string) {
    return db.getWorkerTerminalResourceByOwner(dispatchId)!
  }

  function resourceId(dispatchId: string): string {
    return `wtr_${dispatchId}`
  }

  // The two lookups `OrcaRuntime` offers, as the request stage sees them.
  function mountedPane(paneKey: string | null): WorkerTerminalMountedPaneSource {
    return { getLiveTerminalPaneKey: vi.fn(() => paneKey) }
  }

  it('re-opens the close for a background surface no user could reach', () => {
    seed({
      dispatchId: 'ctx_legacy',
      effects: effect({ surface: 'background', warning: UNDISCOVERABLE_WARNING })
    })

    const requested = db.requestWorkerTerminalRelease('ctx_legacy')

    expect(requested.disposition).toBe('requested')
    // The claim is gone, so the release request is the one the close path needs.
    expect(resource('ctx_legacy')).toMatchObject({
      ownership_state: 'owned',
      release_state: 'requested',
      retained_reason: null
    })
  })

  it('reads the same verdict from a row written after `discovery` replaced the warning prose', () => {
    seed({
      dispatchId: 'ctx_discovery',
      effects: effect({
        surface: 'background',
        discovery: { discoverable: false, reason: 'no_renderer' }
      })
    })

    expect(db.requestWorkerTerminalRelease('ctx_discovery').disposition).toBe('requested')
    expect(resource('ctx_discovery')).toMatchObject({
      ownership_state: 'owned',
      release_state: 'requested'
    })
  })

  it('leaves a claim the renderer made from a mounted pane fenced', () => {
    // A pane a human adopted after the create (`orca terminal focus`) and is typing in now outranks
    // the creation snapshot, and the writer records that as `user_takeover_adopted`. Correcting it
    // back to disposable would close a pane a human is using (R2 on issue #69).
    seed({
      dispatchId: 'ctx_adopted',
      effects: effect({ surface: 'background', warning: UNDISCOVERABLE_WARNING }),
      retainedReason: 'user_takeover_adopted'
    })

    const requested = db.requestWorkerTerminalRelease('ctx_adopted')

    expect(requested.disposition).toBe('retained')
    expect(resource('ctx_adopted')).toMatchObject({
      ownership_state: 'user_owned',
      release_state: 'retained',
      retained_reason: 'user_takeover_adopted'
    })
  })

  it('leaves a real takeover fenced — the renderer did present that pane', () => {
    seed({ dispatchId: 'ctx_visible', effects: effect({ surface: 'visible' }) })

    const requested = db.requestWorkerTerminalRelease('ctx_visible')

    expect(requested).toMatchObject({ disposition: 'retained', reason: 'user_takeover' })
    expect(resource('ctx_visible')).toMatchObject({
      ownership_state: 'user_owned',
      release_state: 'retained',
      retained_reason: 'user_takeover'
    })
  })

  it('leaves the ordinary off-screen spawn fenced — a desktop or a phone can drive it', () => {
    seed({ dispatchId: 'ctx_offscreen', effects: effect({ surface: 'background' }) })

    expect(db.requestWorkerTerminalRelease('ctx_offscreen')).toMatchObject({
      disposition: 'retained',
      reason: 'user_takeover'
    })
    expect(resource('ctx_offscreen').ownership_state).toBe('user_owned')
  })

  it('leaves a row with no recorded surface evidence fenced rather than guessing', () => {
    seed({ dispatchId: 'ctx_no_effects', effects: null })

    expect(db.requestWorkerTerminalRelease('ctx_no_effects')).toMatchObject({
      disposition: 'retained',
      reason: 'user_takeover'
    })
    expect(resource('ctx_no_effects').ownership_state).toBe('user_owned')
  })

  it('corrects the claim only once the Dispatch is settled', () => {
    seed({
      dispatchId: 'ctx_running',
      effects: effect({ surface: 'background', warning: UNDISCOVERABLE_WARNING }),
      workerState: 'ready',
      dispatchStatus: 'dispatched'
    })

    expect(() => db.requestWorkerTerminalRelease('ctx_running')).toThrow(/only a settled worker/)
    expect(resource('ctx_running')).toMatchObject({
      ownership_state: 'user_owned',
      release_state: 'retained'
    })
  })

  it('does not resurrect a claim the Dispatch already gave up on', () => {
    seed({
      dispatchId: 'ctx_stopped',
      effects: effect({ surface: 'background', warning: UNDISCOVERABLE_WARNING }),
      workerState: 'stopped'
    })

    expect(db.requestWorkerTerminalRelease('ctx_stopped')).toMatchObject({
      disposition: 'retained',
      reason: 'worker_state_unproven'
    })
    expect(resource('ctx_stopped').ownership_state).toBe('user_owned')
  })

  it('leaves a released row alone', () => {
    seed({
      dispatchId: 'ctx_released',
      effects: effect({ surface: 'background', warning: UNDISCOVERABLE_WARNING }),
      releaseState: 'released'
    })

    expect(db.requestWorkerTerminalRelease('ctx_released').disposition).toBe('already_released')
    expect(resource('ctx_released').release_state).toBe('released')
  })

  it('never rewrites an explicit retention into surface evidence', () => {
    seed({
      dispatchId: 'ctx_user_requested',
      effects: effect({ surface: 'background', warning: UNDISCOVERABLE_WARNING }),
      retainedReason: 'user_requested'
    })

    expect(db.requestWorkerTerminalRelease('ctx_user_requested').disposition).toBe('retained')
    expect(resource('ctx_user_requested')).toMatchObject({
      ownership_state: 'user_owned',
      retained_reason: 'user_requested'
    })
  })

  it('answers with the refusal cause for a row that is not a takeover claim at all', () => {
    seed({
      dispatchId: 'ctx_owned',
      effects: effect({ surface: 'background', warning: UNDISCOVERABLE_WARNING }),
      ownershipState: 'owned',
      releaseState: 'not_requested',
      retainedReason: null
    })

    expect(db.downgradeUnreachableWorkerTerminalTakeover(resource('ctx_owned'))).toEqual({
      action: 'refused',
      cause: 'no_recorded_claim'
    })
    expect(resource('ctx_owned')).toMatchObject({
      ownership_state: 'owned',
      release_state: 'not_requested',
      retained_reason: null
    })
  })

  it('refuses to correct a row whose Dispatch is not settled, even when called directly', () => {
    // The correction is post-completion cleanup. `requestWorkerTerminalRelease` already refuses an
    // unsettled worker, so this pins the guard where the write is — a second caller cannot bypass it.
    seed({
      dispatchId: 'ctx_running_direct',
      effects: effect({ surface: 'background', warning: UNDISCOVERABLE_WARNING }),
      workerState: 'ready',
      dispatchStatus: 'dispatched'
    })

    expect(
      db.downgradeUnreachableWorkerTerminalTakeover(
        resource('ctx_running_direct'),
        mountedPane(null)
      )
    ).toEqual({ action: 'refused', cause: 'dispatch_unsettled' })
    expect(resource('ctx_running_direct')).toMatchObject({
      ownership_state: 'user_owned',
      release_state: 'retained',
      retained_reason: 'user_takeover'
    })
  })

  it('corrects a claim that carried no label when no pane is mounted', () => {
    // The label is optional on a `user_owned` row (`NULL` reads as the same claim), so the
    // correction has to work for it — otherwise the one unlabelled shape is unprovable for good.
    seed({
      dispatchId: 'ctx_unlabelled',
      effects: effect({ surface: 'background', warning: UNDISCOVERABLE_WARNING }),
      retainedReason: null
    })

    expect(db.requestWorkerTerminalRelease('ctx_unlabelled', mountedPane(null)).disposition).toBe(
      'requested'
    )
    expect(resource('ctx_unlabelled')).toMatchObject({
      ownership_state: 'owned',
      release_state: 'requested',
      retained_reason: null
    })
  })

  it('refuses to correct a row that already left the retained states', () => {
    // Only a row that never entered the close path may be reclaimed: once it is `releasing` a close
    // may already have happened, so rewriting it to disposable would make the later receipt claim
    // an archive it never captured.
    seed({
      dispatchId: 'ctx_already_closing',
      effects: effect({ surface: 'background', warning: UNDISCOVERABLE_WARNING }),
      releaseState: 'releasing'
    })

    expect(db.requestWorkerTerminalRelease('ctx_already_closing')).toMatchObject({
      disposition: 'retained',
      reason: 'user_takeover'
    })
    expect(resource('ctx_already_closing')).toMatchObject({
      ownership_state: 'user_owned',
      release_state: 'releasing',
      retained_reason: 'user_takeover'
    })
  })

  // W11 probe D: on a row the old writer had already fenced, a real keystroke was dropped
  // (`changed=0`) and the terminal was closed anyway. The creation snapshot says nobody could have
  // been there; a pane mounted on that handle now is the counter-example, so the request stage has
  // to ask before it corrects the claim rather than after it has already closed the pane.
  describe('a pane mounted on the handle right now', () => {
    it('keeps the legacy takeover fenced instead of correcting and closing it', () => {
      seed({
        dispatchId: 'ctx_legacy_live',
        effects: effect({ surface: 'background', warning: UNDISCOVERABLE_WARNING })
      })
      const mounted = mountedPane(PANE_KEY)

      const requested = db.requestWorkerTerminalRelease('ctx_legacy_live', mounted)

      // Retained means `worker-release` returns a receipt here and never reaches the close path.
      expect(requested).toMatchObject({ disposition: 'retained', reason: 'pane_mounted' })
      expect(mounted.getLiveTerminalPaneKey).toHaveBeenCalledWith(HANDLE)
      expect(resource('ctx_legacy_live')).toMatchObject({
        ownership_state: 'user_owned',
        release_state: 'retained',
        retained_reason: 'user_takeover'
      })
    })

    it('records the confirmed mount when the legacy claim carried no label', () => {
      // `changed` is the write this stage used to skip: the row now states the fact the receipt
      // reports instead of leaving a NULL that reads as "unproven claim".
      seed({
        dispatchId: 'ctx_legacy_live_unlabelled',
        effects: effect({ surface: 'background', warning: UNDISCOVERABLE_WARNING }),
        retainedReason: null
      })

      expect(
        db.requestWorkerTerminalRelease('ctx_legacy_live_unlabelled', mountedPane(PANE_KEY))
      ).toMatchObject({ disposition: 'retained', reason: 'pane_mounted' })
      expect(resource('ctx_legacy_live_unlabelled')).toMatchObject({
        ownership_state: 'user_owned',
        release_state: 'retained',
        retained_reason: 'user_takeover'
      })
    })

    it('treats a liveness-gated null as "no pane" instead of falling back to the looser lookup', () => {
      // A closed tab must not keep the row fenced: the looser lookup still answers for a handle whose
      // leaf is gone, and falling back to it would trade issue #69's close for a permanent fence.
      seed({
        dispatchId: 'ctx_gone',
        effects: effect({ surface: 'background', warning: UNDISCOVERABLE_WARNING })
      })

      expect(
        db.requestWorkerTerminalRelease('ctx_gone', {
          getLiveTerminalPaneKey: () => null,
          getTerminalPaneKey: () => PANE_KEY
        }).disposition
      ).toBe('requested')
      expect(resource('ctx_gone').ownership_state).toBe('owned')
    })

    it('is never consulted for a claim the creation record says a user could reach', () => {
      seed({ dispatchId: 'ctx_visible_live', effects: effect({ surface: 'visible' }) })
      const mounted = mountedPane(PANE_KEY)

      expect(db.requestWorkerTerminalRelease('ctx_visible_live', mounted)).toMatchObject({
        disposition: 'retained',
        reason: 'user_takeover'
      })
      expect(mounted.getLiveTerminalPaneKey).not.toHaveBeenCalled()
    })

    it('still releases an owned row whose pane is mounted — that is what a normal close is', () => {
      // The mounted-pane check guards the correction, not release itself: a worker's own agent
      // terminal is normally mounted in a tab, and release is exactly the operation that closes it.
      seed({
        dispatchId: 'ctx_owned_live',
        effects: effect({ surface: 'visible' }),
        ownershipState: 'owned',
        releaseState: 'not_requested',
        retainedReason: null
      })
      const mounted = mountedPane(PANE_KEY)

      expect(db.requestWorkerTerminalRelease('ctx_owned_live', mounted).disposition).toBe(
        'requested'
      )
      expect(mounted.getLiveTerminalPaneKey).not.toHaveBeenCalled()
      expect(resource('ctx_owned_live')).toMatchObject({
        ownership_state: 'owned',
        release_state: 'requested'
      })
    })
  })

  // The issue #69 invariant behind the close path: output is preserved first, and only then may the
  // row enter the states in which a close is allowed. Pinned here through the DB entry point that
  // performs both halves, because the ordering is what the close caller relies on.
  describe('the archive is committed before the row may be closed', () => {
    it('cannot move a requested row to releasing while no archive row exists', () => {
      seed({
        dispatchId: 'ctx_archive_first',
        effects: effect({ surface: 'background', warning: UNDISCOVERABLE_WARNING })
      })
      expect(db.requestWorkerTerminalRelease('ctx_archive_first').disposition).toBe('requested')
      expect(db.getWorkerTerminalArchive('ctx_archive_first')).toBeUndefined()

      // A commit that captured nothing must throw and roll back instead of advancing the row.
      expect(() =>
        db.commitWorkerTerminalArchiveForRelease({
          dispatchId: 'ctx_archive_first',
          resourceId: resourceId('ctx_archive_first'),
          archiveSource: 'terminal',
          archiveStatus: 'captured'
        })
      ).toThrow(/could not be preserved/)
      expect(resource('ctx_archive_first')).toMatchObject({
        release_state: 'requested',
        archive_status: null
      })
      expect(db.getWorkerTerminalArchive('ctx_archive_first')).toBeUndefined()

      const committed = db.commitWorkerTerminalArchiveForRelease({
        dispatchId: 'ctx_archive_first',
        resourceId: resourceId('ctx_archive_first'),
        kind: 'terminal_tail',
        content: '$ done\n',
        archiveSource: 'terminal',
        archiveStatus: 'captured'
      })

      // `releasing` is the only state the close path accepts, and it is reached with the archive
      // already readable — never the other way round.
      expect(committed).toMatchObject({ release_state: 'releasing', archive_status: 'captured' })
      expect(db.getWorkerTerminalArchive('ctx_archive_first')).toMatchObject({
        resource_id: resourceId('ctx_archive_first'),
        kind: 'terminal_tail'
      })
    })
  })

  it('is idempotent: a corrected row requests once and keeps requesting', () => {
    seed({
      dispatchId: 'ctx_twice',
      effects: effect({ surface: 'background', warning: UNDISCOVERABLE_WARNING })
    })

    expect(db.requestWorkerTerminalRelease('ctx_twice').disposition).toBe('requested')
    expect(db.requestWorkerTerminalRelease('ctx_twice').disposition).toBe('requested')
    expect(resource('ctx_twice')).toMatchObject({
      ownership_state: 'owned',
      release_state: 'requested'
    })
  })
})
