import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  createOrchestrationWorkerReleaseHarness,
  workerReleaseReceipt
} from './worker-release.test-support'

// The 89 rows issue #69 left behind were written by the old takeover path: it honoured any
// `workerTerminalUserInput` claim without looking at the surface, so a background terminal Orca
// never made discoverable was fenced as `user_owned / retained / user_takeover` and `worker-release`
// could never reach the close (`i1-takeover-cause` §1.2/§1.3, §2.5).
//
// These cases do not reproduce the claim — they write the row the claim left behind, which is what
// a retry on an existing row actually meets — and pin both halves of the request-stage correction:
// a surface-backed claim is corrected and the terminal really closes, a real takeover is not.
const h = createOrchestrationWorkerReleaseHarness()
beforeEach(() => h.setup())
afterEach(() => h.cleanup())

const UNDISCOVERABLE_WARNING =
  'Terminal term_worker is running, but Orca could not make it discoverable. ' +
  'Run `orca terminal focus --terminal term_worker` to reveal and focus it.'

function recordSurface(
  dispatchId: string,
  extra: { surface?: 'visible' | 'background'; warning?: string }
): void {
  h.db.db
    .prepare('UPDATE worker_dispatches SET effects = ? WHERE dispatch_id = ?')
    .run(
      JSON.stringify([
        { kind: 'terminal', role: 'agent', action: 'created', id: 'term_worker', ...extra }
      ]),
      dispatchId
    )
}

// The exact state the old writer committed: ownership and release intent, with the archive it
// deleted on takeover.
function recordLegacyTakeover(
  dispatchId: string,
  retainedReason: 'user_takeover' | 'user_takeover_adopted' = 'user_takeover'
): void {
  const resource = h.db.getWorkerTerminalResourceByOwner(dispatchId)!
  h.db.db
    .prepare(
      `UPDATE worker_terminal_resources
       SET ownership_state = 'user_owned', release_state = 'retained',
           retained_reason = ?, updated_at = datetime('now')
       WHERE id = ?`
    )
    .run(retainedReason, resource.id)
  h.db.db.prepare('DELETE FROM worker_terminal_archives WHERE dispatch_id = ?').run(dispatchId)
}

describe('workerRelease on a row a surface-blind takeover claim left fenced', () => {
  it('closes the terminal instead of replaying the user_takeover receipt', async () => {
    const worker = await h.startSettledWorker()
    recordSurface(worker.dispatchId, { surface: 'background', warning: UNDISCOVERABLE_WARNING })
    recordLegacyTakeover(worker.dispatchId)

    const draft = await workerReleaseReceipt(h, { dispatch: worker.dispatchId })

    expect(draft).toMatchObject({ state: 'released', processAction: 'closed_agent_terminal' })
    expect(draft.reason).toBeUndefined()
    expect(h.runtime.closeTerminal).toHaveBeenCalledWith('term_worker')
    expect(h.db.getWorkerTerminalResourceByOwner(worker.dispatchId)).toMatchObject({
      ownership_state: 'released',
      release_state: 'released',
      retained_reason: null
    })
  })

  it('keeps the close idempotent on retry', async () => {
    const worker = await h.startSettledWorker()
    recordSurface(worker.dispatchId, { surface: 'background', warning: UNDISCOVERABLE_WARNING })
    recordLegacyTakeover(worker.dispatchId)

    await h.call('orchestration.workerRelease', { dispatch: worker.dispatchId })
    const retry = await workerReleaseReceipt(h, { dispatch: worker.dispatchId })

    expect(retry).toMatchObject({ state: 'already_released', processAction: 'none' })
    expect(h.runtime.closeTerminal).toHaveBeenCalledTimes(1)
  })

  it('still fences a real takeover on a presented pane', async () => {
    const worker = await h.startSettledWorker()
    recordSurface(worker.dispatchId, { surface: 'visible' })
    recordLegacyTakeover(worker.dispatchId)

    const receipt = await workerReleaseReceipt(h, { dispatch: worker.dispatchId })

    expect(receipt).toMatchObject({
      state: 'retained',
      reason: 'user_takeover',
      processAction: 'none'
    })
    expect(receipt.recovery).toContain('close that pane yourself')
    expect(h.runtime.closeTerminal).not.toHaveBeenCalled()
    expect(h.db.getWorkerTerminalResourceByOwner(worker.dispatchId)).toMatchObject({
      ownership_state: 'user_owned',
      release_state: 'retained',
      retained_reason: 'user_takeover'
    })
  })

  it('still fences a takeover on a plain off-screen spawn', async () => {
    const worker = await h.startSettledWorker()
    recordSurface(worker.dispatchId, { surface: 'background' })
    recordLegacyTakeover(worker.dispatchId)

    const receipt = await workerReleaseReceipt(h, { dispatch: worker.dispatchId })

    expect(receipt).toMatchObject({ state: 'retained', reason: 'user_takeover' })
    expect(h.runtime.closeTerminal).not.toHaveBeenCalled()
  })

  it('still fences a takeover when no surface was ever recorded', async () => {
    const worker = await h.startSettledWorker()
    recordLegacyTakeover(worker.dispatchId)

    const receipt = await workerReleaseReceipt(h, { dispatch: worker.dispatchId })

    expect(receipt).toMatchObject({ state: 'retained', reason: 'user_takeover' })
    expect(h.runtime.closeTerminal).not.toHaveBeenCalled()
  })

  it('still fences a pane a renderer proved it was typing in', async () => {
    const worker = await h.startSettledWorker()
    recordSurface(worker.dispatchId, {
      surface: 'background',
      warning: UNDISCOVERABLE_WARNING
    })
    // First-hand pane evidence outranks the creation snapshot; the writer labels it as adopted.
    recordLegacyTakeover(worker.dispatchId, 'user_takeover_adopted')

    const receipt = await workerReleaseReceipt(h, { dispatch: worker.dispatchId })

    expect(receipt.state).toBe('retained')
    expect(receipt.reason).not.toBe('background_surface')
    expect(h.runtime.closeTerminal).not.toHaveBeenCalled()
    expect(h.db.getWorkerTerminalResourceByOwner(worker.dispatchId)).toMatchObject({
      ownership_state: 'user_owned',
      retained_reason: 'user_takeover_adopted'
    })
  })
})
