import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { OrchestrationDb } from '../../db'
import {
  PANE_KEY,
  resourceIdOf,
  seedWorkerTerminalRow,
  undiscoverableSurface
} from './worker-terminal-release-test-fixture'

// Issue #69 (R5 nit 3): the label a discounted claim writes mid-release used to outlive the release
// itself, so `worker-list` reported a retention reason for a terminal that was already gone. Both
// settle paths now clear it, and these cases pin that they cannot drift apart again.
describe('settling a release leaves no retention label', () => {
  const dispatchId = 'ctx_mid_release'
  let db: OrchestrationDb

  beforeEach(() => {
    db = new OrchestrationDb(':memory:')
    seedWorkerTerminalRow(db, {
      dispatchId,
      effects: [undiscoverableSurface()],
      releaseState: 'requested'
    })
  })
  afterEach(() => db.close())

  /** What `markWorkerTerminalUserOwned` writes when a discounted claim lands on the row. */
  function claimMidRelease(): void {
    expect(db.markWorkerTerminalUserOwned(PANE_KEY, { claimSource: 'terminal_handle' })).toBe(0)
    expect(resource()).toMatchObject({
      ownership_state: 'owned',
      release_state: 'requested',
      retained_reason: 'background_surface'
    })
  }

  function resource() {
    return db.getWorkerTerminalResource(resourceIdOf(dispatchId))
  }

  it('clears the surface label a discounted claim left during the release', () => {
    claimMidRelease()

    const settled = db.settleWorkerTerminalRelease(resourceIdOf(dispatchId))

    expect(settled).toMatchObject({ ownership_state: 'released', release_state: 'released' })
    expect(settled.retained_reason).toBeNull()
    expect(resource()?.retained_reason).toBeNull()
  })

  it('clears it on the death-certificate path too, so the two settles agree', () => {
    claimMidRelease()
    // The dead path only settles a release whose output was already frozen, so the archive exists.
    db.storeWorkerTerminalArchive({
      dispatchId,
      resourceId: resourceIdOf(dispatchId),
      kind: 'terminal_tail',
      content: 'worker output'
    })

    expect(
      db.settleDeadWorkerTerminalRelease({
        requestingDispatchId: dispatchId,
        resourceId: resourceIdOf(dispatchId),
        processIncarnation: 'inc:1'
      }).disposition
    ).toBe('released')
    expect(resource()?.release_state).toBe('released')
    expect(resource()?.retained_reason).toBeNull()
  })

  it('keeps the label on a row it does not settle', () => {
    // The UPDATE is still guarded by the release states it may settle: an explicitly retained row is
    // not released by this call, so its recorded reason must survive it.
    db.revertWorkerTerminalReleaseToRetained(resourceIdOf(dispatchId), 'user_requested')

    const settled = db.settleWorkerTerminalRelease(resourceIdOf(dispatchId))

    expect(settled.release_state).toBe('retained')
    expect(settled.retained_reason).toBe('user_requested')
  })
})
