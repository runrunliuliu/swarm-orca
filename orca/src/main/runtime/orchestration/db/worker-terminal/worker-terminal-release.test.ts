import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { OrchestrationDb } from '../../db'
import {
  HANDLE,
  PANE_KEY,
  mountedPane,
  proseOnlySurface,
  resourceIdOf,
  seedLegacyTakeoverRow,
  seedWorkerTerminalRow,
  terminalEffect,
  undiscoverableSurface,
  type WorkerTerminalRowSeed
} from './worker-terminal-release-test-fixture'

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

  function seed(
    dispatchId: string,
    overrides: Partial<Omit<WorkerTerminalRowSeed, 'dispatchId'>> = {}
  ) {
    seedLegacyTakeoverRow(db, { dispatchId, effects: [undiscoverableSurface()], ...overrides })
  }

  function resource(dispatchId: string) {
    return db.getWorkerTerminalResourceByOwner(dispatchId)!
  }

  it.each([
    ['the reveal warning a pre-`discovery` build wrote', [proseOnlySurface()]],
    ['the structured `discovery` field that replaced it', [undiscoverableSurface()]]
  ])('re-opens the close for a background surface no user could reach (%s)', (_label, effects) => {
    seed('ctx_legacy', { effects })

    const requested = db.requestWorkerTerminalRelease('ctx_legacy')

    expect(requested.disposition).toBe('requested')
    // The claim is gone, so the release request is the one the close path needs.
    expect(resource('ctx_legacy')).toMatchObject({
      ownership_state: 'owned',
      release_state: 'requested',
      retained_reason: null
    })
  })

  it('leaves a claim the renderer made from a mounted pane fenced', () => {
    // A pane a human adopted after the create (`orca terminal focus`) and is typing in now outranks
    // the creation snapshot, and the writer records that as `user_takeover_adopted`. Correcting it
    // back to disposable would close a pane a human is using (R2 on issue #69).
    seed('ctx_adopted', { retainedReason: 'user_takeover_adopted' })

    const requested = db.requestWorkerTerminalRelease('ctx_adopted')

    expect(requested.disposition).toBe('retained')
    expect(resource('ctx_adopted')).toMatchObject({
      ownership_state: 'user_owned',
      release_state: 'retained',
      retained_reason: 'user_takeover_adopted'
    })
  })

  it.each([
    ['a real takeover the renderer presented', [terminalEffect({ surface: 'visible' })]],
    [
      'the ordinary off-screen spawn a desktop or a phone can drive',
      [terminalEffect({ surface: 'background' })]
    ],
    ['a row with no recorded surface evidence at all', []]
  ])('leaves %s fenced rather than guessing', (_label, effects) => {
    seed('ctx_fenced', { effects })

    expect(db.requestWorkerTerminalRelease('ctx_fenced')).toMatchObject({
      disposition: 'retained',
      reason: 'user_takeover'
    })
    expect(resource('ctx_fenced')).toMatchObject({
      ownership_state: 'user_owned',
      release_state: 'retained',
      retained_reason: 'user_takeover'
    })
  })

  it('corrects the claim only once the Dispatch is settled', () => {
    seed('ctx_running', { workerState: 'ready', dispatchStatus: 'dispatched' })

    expect(() => db.requestWorkerTerminalRelease('ctx_running')).toThrow(/only a settled worker/)
    expect(resource('ctx_running')).toMatchObject({
      ownership_state: 'user_owned',
      release_state: 'retained'
    })
  })

  it('does not resurrect a claim the Dispatch already gave up on', () => {
    seed('ctx_stopped', { workerState: 'stopped' })

    expect(db.requestWorkerTerminalRelease('ctx_stopped')).toMatchObject({
      disposition: 'retained',
      reason: 'worker_state_unproven'
    })
    expect(resource('ctx_stopped').ownership_state).toBe('user_owned')
  })

  it('leaves a released row alone', () => {
    seed('ctx_released', { releaseState: 'released' })

    expect(db.requestWorkerTerminalRelease('ctx_released').disposition).toBe('already_released')
    expect(resource('ctx_released').release_state).toBe('released')
  })

  it('never rewrites an explicit retention into surface evidence', () => {
    seed('ctx_user_requested', { retainedReason: 'user_requested' })

    expect(db.requestWorkerTerminalRelease('ctx_user_requested').disposition).toBe('retained')
    expect(resource('ctx_user_requested')).toMatchObject({
      ownership_state: 'user_owned',
      retained_reason: 'user_requested'
    })
  })

  it('answers with the refusal cause for a row that is not a takeover claim at all', () => {
    seedWorkerTerminalRow(db, { dispatchId: 'ctx_owned', effects: [undiscoverableSurface()] })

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
    seed('ctx_running_direct', { workerState: 'ready', dispatchStatus: 'dispatched' })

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
    seed('ctx_unlabelled', { retainedReason: null })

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
    seed('ctx_already_closing', { releaseState: 'releasing' })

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
    it.each([
      ['the recorded label', 'user_takeover'],
      ['no label at all', null]
    ])(
      'keeps the legacy takeover fenced instead of correcting and closing it (%s)',
      (_label, reason) => {
        seed('ctx_legacy_live', { retainedReason: reason })
        const mounted = mountedPane(PANE_KEY)

        const requested = db.requestWorkerTerminalRelease('ctx_legacy_live', mounted)

        // Retained means `worker-release` returns a receipt here and never reaches the close path.
        expect(requested).toMatchObject({ disposition: 'retained', reason: 'pane_mounted' })
        expect(mounted.getLiveTerminalPaneKey).toHaveBeenCalledWith(HANDLE)
        // `retained_reason` is the write this stage used to skip for an unlabelled row: the row now
        // states the fact the receipt reports instead of leaving a NULL that reads as "unproven claim".
        expect(resource('ctx_legacy_live')).toMatchObject({
          ownership_state: 'user_owned',
          release_state: 'retained',
          retained_reason: 'user_takeover'
        })
      }
    )

    it('treats a liveness-gated null as "no pane" instead of falling back to the looser lookup', () => {
      // A closed tab must not keep the row fenced: the looser lookup still answers for a handle whose
      // leaf is gone, and falling back to it would trade issue #69's close for a permanent fence.
      seed('ctx_gone')

      expect(
        db.requestWorkerTerminalRelease('ctx_gone', {
          getLiveTerminalPaneKey: () => null,
          getTerminalPaneKey: () => PANE_KEY
        }).disposition
      ).toBe('requested')
      expect(resource('ctx_gone').ownership_state).toBe('owned')
    })

    it('is never consulted for a row the creation record already decided', () => {
      // The mounted-pane check guards the correction, not release itself. A claim the record says a
      // user could reach is a real takeover, and an owned row whose agent terminal is mounted in a
      // tab is what a normal close is: neither asks.
      seed('ctx_visible_live', { effects: [terminalEffect({ surface: 'visible' })] })
      seedWorkerTerminalRow(db, {
        dispatchId: 'ctx_owned_live',
        effects: [terminalEffect({ surface: 'visible' })]
      })
      const reachable = mountedPane(PANE_KEY)
      const owned = mountedPane(PANE_KEY)

      expect(db.requestWorkerTerminalRelease('ctx_visible_live', reachable)).toMatchObject({
        disposition: 'retained',
        reason: 'user_takeover'
      })
      expect(reachable.getLiveTerminalPaneKey).not.toHaveBeenCalled()

      expect(db.requestWorkerTerminalRelease('ctx_owned_live', owned).disposition).toBe('requested')
      expect(owned.getLiveTerminalPaneKey).not.toHaveBeenCalled()
      expect(resource('ctx_owned_live')).toMatchObject({
        ownership_state: 'owned',
        release_state: 'requested'
      })
    })
  })

  // The issue #69 invariant behind the close path: output is preserved first, and only then may the
  // row enter the states in which a close is allowed. Pinned here through the DB entry point that
  // performs both halves, because the ordering is what the close caller relies on.
  it('cannot move a requested row to releasing while no archive row exists', () => {
    seed('ctx_archive_first')

    expect(db.requestWorkerTerminalRelease('ctx_archive_first').disposition).toBe('requested')
    expect(db.getWorkerTerminalArchive('ctx_archive_first')).toBeUndefined()

    // A commit that captured nothing must throw and roll back instead of advancing the row.
    expect(() =>
      db.commitWorkerTerminalArchiveForRelease({
        dispatchId: 'ctx_archive_first',
        resourceId: resourceIdOf('ctx_archive_first'),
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
      resourceId: resourceIdOf('ctx_archive_first'),
      kind: 'terminal_tail',
      content: '$ done\n',
      archiveSource: 'terminal',
      archiveStatus: 'captured'
    })

    // `releasing` is the only state the close path accepts, and it is reached with the archive
    // already readable — never the other way round.
    expect(committed).toMatchObject({ release_state: 'releasing', archive_status: 'captured' })
    expect(db.getWorkerTerminalArchive('ctx_archive_first')).toMatchObject({
      resource_id: resourceIdOf('ctx_archive_first'),
      kind: 'terminal_tail'
    })
  })

  it('is idempotent: a corrected row requests once and keeps requesting', () => {
    seed('ctx_twice')

    expect(db.requestWorkerTerminalRelease('ctx_twice').disposition).toBe('requested')
    expect(db.requestWorkerTerminalRelease('ctx_twice').disposition).toBe('requested')
    expect(resource('ctx_twice')).toMatchObject({
      ownership_state: 'owned',
      release_state: 'requested'
    })
  })
})
