import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createOrchestrationWorkerReleaseHarness,
  workerReleaseReceipt
} from './worker-release.test-support'
import { retainedRecovery } from '../../../../orchestration/worker-terminal-ownership'
import type { WorkerTerminalRetainedReason } from '../../../../orchestration/worker-terminal-ownership'

// Issue #69: a settled Dispatch's `surface: background` terminal came back
// `{"state":"retained","reason":"user_takeover","processAction":"none"}`, so the process was never
// closed and the strict Run could not retire. These cases pin both halves of the fix: a terminal no
// pane ever hosted is really closed, and a pane a human is demonstrably typing in is never closed —
// including the one `worker-start` could not make discoverable and the user adopted afterwards.
const h = createOrchestrationWorkerReleaseHarness()
beforeEach(() => h.setup())
afterEach(() => h.cleanup())

/**
 * What `worker-topology` records when no renderer could adopt the terminal into a tab.
 *
 * Only the structured field is written: the reveal `warning` next to it is prose the writer owns and
 * may reword, and no reader in the release path is allowed to parse it.
 */
function recordUndiscoverableSurface(dispatchId: string): void {
  h.db.db.prepare('UPDATE worker_dispatches SET effects = ? WHERE dispatch_id = ?').run(
    JSON.stringify([
      {
        kind: 'terminal',
        role: 'agent',
        action: 'created',
        id: 'term_worker',
        surface: 'background',
        warning:
          'Terminal term_worker is running, but Orca could not make it discoverable. ' +
          'Run `orca terminal focus --terminal term_worker` to reveal and focus it.',
        discovery: {
          discoverable: false,
          reason: 'no_renderer',
          closeCommand: 'orca terminal close --terminal term_worker'
        }
      }
    ]),
    dispatchId
  )
}

function recordPresentedSurface(dispatchId: string): void {
  h.db.db.prepare('UPDATE worker_dispatches SET effects = ? WHERE dispatch_id = ?').run(
    JSON.stringify([
      {
        kind: 'terminal',
        role: 'agent',
        action: 'created',
        id: 'term_worker',
        surface: 'visible'
      }
    ]),
    dispatchId
  )
}

describe('workerRelease on a terminal no pane ever hosted', () => {
  it('closes it instead of retaining it forever', async () => {
    const worker = await h.startSettledWorker()
    recordUndiscoverableSurface(worker.dispatchId)

    // Addressed by the public terminal handle: that names a terminal, not a mounted pane, so it
    // cannot overrule the creation snapshot.
    await expect(
      h.call('orchestration.workerTerminalUserInput', { terminal: 'term_worker' })
    ).resolves.toEqual({ changed: 0 })
    expect(h.db.getWorkerTerminalResourceByOwner(worker.dispatchId)).toMatchObject({
      ownership_state: 'owned',
      retained_reason: 'background_surface'
    })

    const receipt = await workerReleaseReceipt(h, { dispatch: worker.dispatchId })

    expect(receipt).toMatchObject({ state: 'released', processAction: 'closed_agent_terminal' })
    expect(receipt.reason).toBeUndefined()
    expect(h.runtime.closeTerminal).toHaveBeenCalledWith('term_worker')
    expect(h.db.getWorkerTerminalResourceByOwner(worker.dispatchId)?.release_state).toBe('released')
  })

  it('closes it even when the claim arrives after the release request', async () => {
    const worker = await h.startSettledWorker()
    recordUndiscoverableSurface(worker.dispatchId)
    await expect(
      h.call('orchestration.workerTerminalUserInput', { terminal: 'term_worker' })
    ).resolves.toEqual({ changed: 0 })

    const receipt = await workerReleaseReceipt(h, { dispatch: worker.dispatchId })
    expect(receipt.state).toBe('released')

    // A late claim on the released row must not resurrect a takeover fence.
    await expect(
      h.call('orchestration.workerTerminalUserInput', { terminal: 'term_worker' })
    ).resolves.toEqual({ changed: 0 })
    expect(h.db.getWorkerTerminalResourceByOwner(worker.dispatchId)?.release_state).toBe('released')
  })

  it('never reports a background surface as a user takeover', async () => {
    const worker = await h.startSettledWorker()
    recordUndiscoverableSurface(worker.dispatchId)
    await h.call('orchestration.workerTerminalUserInput', { terminal: 'term_worker' })

    const receipt = await workerReleaseReceipt(h, { dispatch: worker.dispatchId })

    expect(receipt.reason).not.toBe('user_takeover')
  })
})

// R2 必改 2a: the case W1 had no test for, and the one that closes a pane a human is typing in.
describe('a pane adopted after the start could not make it discoverable', () => {
  // The provenance hop lives in the `orchestration.workerTerminalUserInput` handler, so every case
  // here goes through the real RPC method (`h.call`) rather than re-deriving what the handler does.
  // A helper that called `resolveWorkerTerminalUserInputClaim` + the writer by hand stayed green
  // with the call site deleted, which is exactly the connection release safety depends on (R5 M3a).
  const MOBILE = { clientKind: 'mobile' as const }
  const DESKTOP = { clientKind: 'runtime' as const }

  it('records the takeover when the renderer names the pane it is typing in', async () => {
    const worker = await h.startSettledWorker()
    recordUndiscoverableSurface(worker.dispatchId)

    // The user ran `orca terminal focus` (the recovery the creation receipt recommended) and typed,
    // so the renderer sent the pane key it is attached to — first-hand evidence of a mounted pane.
    await expect(
      h.call('orchestration.workerTerminalUserInput', { paneKey: h.workerPaneKey }, DESKTOP)
    ).resolves.toEqual({ changed: 1 })
    expect(h.db.getWorkerTerminalResourceByOwner(worker.dispatchId)).toMatchObject({
      ownership_state: 'user_owned',
      release_state: 'retained',
      retained_reason: 'user_takeover_adopted'
    })

    const receipt = await workerReleaseReceipt(h, { dispatch: worker.dispatchId })

    expect(receipt).toMatchObject({ state: 'retained', reason: 'user_takeover_adopted' })
    expect(receipt.processAction).toBe('none')
    expect(h.runtime.closeTerminal).not.toHaveBeenCalled()
    // The receipt has to carry both facts, or the operator cannot tell this from a retryable close.
    expect(receipt.recovery).toContain('orca terminal focus')
    expect(receipt.recovery).toContain('close that pane yourself')
    expect(h.db.getWorkerTerminalResourceByOwner(worker.dispatchId)?.release_state).toBe('retained')
  })

  it('does not record a takeover when only the public handle names the terminal', async () => {
    const worker = await h.startSettledWorker()
    recordUndiscoverableSurface(worker.dispatchId)

    // R2 必改 2b: no pane identity, a settled Dispatch, and a terminal no pane ever hosted. The
    // claim must not fence the row, so release keeps the authority to close it. The caller is the
    // desktop renderer, which has the pane key and did not send it — not first-hand evidence.
    await expect(
      h.call('orchestration.workerTerminalUserInput', { terminal: 'term_worker' }, DESKTOP)
    ).resolves.toEqual({ changed: 0 })
    expect(h.db.getWorkerTerminalResourceByOwner(worker.dispatchId)).toMatchObject({
      ownership_state: 'owned',
      retained_reason: 'background_surface'
    })

    const receipt = await workerReleaseReceipt(h, { dispatch: worker.dispatchId })

    expect(receipt).toMatchObject({ state: 'released', processAction: 'closed_agent_terminal' })
    expect(h.runtime.closeTerminal).toHaveBeenCalledWith('term_worker')
  })

  it('records the takeover when a paired phone reports a key against a live pane', async () => {
    const worker = await h.startSettledWorker()
    recordUndiscoverableSurface(worker.dispatchId)
    // The phone holds a handle, never a pane key, and the pane really exists: a key was typed into
    // it. R5 probe B' is this case and it used to end in a closed pane.
    h.runtime.registerPreAllocatedHandleForPty('pty-worker', 'term_worker')
    h.runtime.registerPty('pty-worker', 'repo::worktree', undefined, {
      tabId: 'tab_worker',
      leafId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    })

    await expect(
      h.call('orchestration.workerTerminalUserInput', { terminal: 'term_worker' }, MOBILE)
    ).resolves.toEqual({ changed: 1 })
    expect(h.db.getWorkerTerminalResourceByOwner(worker.dispatchId)).toMatchObject({
      ownership_state: 'user_owned',
      release_state: 'retained',
      retained_reason: 'user_takeover_adopted'
    })

    const receipt = await workerReleaseReceipt(h, { dispatch: worker.dispatchId })

    expect(receipt).toMatchObject({ state: 'retained', reason: 'user_takeover_adopted' })
    expect(h.runtime.closeTerminal).not.toHaveBeenCalled()
    expect(receipt.recovery).toContain('close that pane yourself')
  })

  it('discounts a phone report whose pane is already gone', async () => {
    const worker = await h.startSettledWorker()
    recordUndiscoverableSurface(worker.dispatchId)
    // Nothing live backs the handle any more, so there is no keystroke to attribute: the phone's
    // provenance is only first-hand while the pane it names still exists.
    h.runtime.registerPreAllocatedHandleForPty('pty-worker', 'term_worker')
    h.runtime.registerPty('pty-worker', 'repo::worktree', undefined, {
      tabId: 'tab_worker',
      leafId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    })
    vi.spyOn(h.runtime, 'getLiveTerminalPaneKey').mockReturnValue(null)

    await expect(
      h.call('orchestration.workerTerminalUserInput', { terminal: 'term_worker' }, MOBILE)
    ).resolves.toEqual({ changed: 0 })
    expect(h.db.getWorkerTerminalResourceByOwner(worker.dispatchId)).toMatchObject({
      ownership_state: 'owned',
      retained_reason: 'background_surface'
    })
  })

  it('still fences a takeover on a terminal the renderer did present', async () => {
    const worker = await h.startSettledWorker()
    recordPresentedSurface(worker.dispatchId)

    await expect(
      h.call('orchestration.workerTerminalUserInput', { paneKey: h.workerPaneKey })
    ).resolves.toEqual({ changed: 1 })

    const receipt = await workerReleaseReceipt(h, { dispatch: worker.dispatchId })

    expect(receipt).toMatchObject({
      state: 'retained',
      reason: 'user_takeover',
      processAction: 'none'
    })
    expect(h.runtime.closeTerminal).not.toHaveBeenCalled()
  })
})

describe('retained receipts name an executable way out', () => {
  it('returns a recovery step instead of a bare processAction: none on identity loss', async () => {
    const worker = await h.startSettledWorker()
    // The recorded process is no longer the one the runtime answers for.
    h.db.db
      .prepare("UPDATE dispatch_contexts SET process_incarnation = 'inc:other' WHERE id = ?")
      .run(worker.dispatchId)

    const receipt = await workerReleaseReceipt(h, { dispatch: worker.dispatchId })

    expect(receipt).toMatchObject({
      state: 'retained',
      reason: 'identity_unproven',
      processAction: 'none'
    })
    expect(receipt.recovery).toContain(`worker-show --dispatch ${worker.dispatchId}`)
    expect(receipt.recovery).toMatch(/retry worker-release/i)
  })

  it('gives the request-stage receipt the surface evidence too', async () => {
    const worker = await h.startSettledWorker()
    recordUndiscoverableSurface(worker.dispatchId)
    // A row that carries both facts — a takeover claim and a surface label (the shape a hand-repaired
    // or partially corrected row has). The release decision reads it as the takeover it claims to be
    // and retains it at the request stage, which is the only retained arm that has a `user_takeover`
    // label and a surface at the same time (R5 §7.2-1).
    h.db.db
      .prepare(
        "UPDATE worker_terminal_resources SET ownership_state = 'user_owned', release_state = 'retained', retained_reason = 'background_surface' WHERE owner_dispatch_id = ?"
      )
      .run(worker.dispatchId)

    const receipt = await workerReleaseReceipt(h, { dispatch: worker.dispatchId })

    expect(receipt).toMatchObject({ state: 'retained', reason: 'user_takeover' })
    expect(h.runtime.closeTerminal).not.toHaveBeenCalled()
    // Only the undiscoverable variant says this; before the request path carried the surface it told
    // the caller to close a pane the creation record says no Orca window ever hosted.
    expect(receipt.recovery).toContain('do not try to close anything by hand')
    expect(receipt.recovery).toContain('orchestration owner')
  })

  it('keeps a retryable close and a retired residual as two different receipts', () => {
    // A claim orchestration discounted is still owned, so its recovery may promise the close it can
    // really perform — and must not mix in the "retire by settlement" advice that belongs to a
    // takeover the record cannot disprove (R2 必改 3).
    const discounted = retainedRecovery('ctx_demo', 'background_surface', 'undiscoverable')
    expect(discounted).toContain('retry worker-release to close it')
    expect(discounted).not.toMatch(/retire|retired by Dispatch settlement|residual/)

    // A takeover nobody can attribute (a row recorded before the surface was consulted) can never be
    // closed by release, so its advice must not be "retry" — it has to name the human escape hatch.
    const unattributable = retainedRecovery('ctx_demo', 'user_takeover', 'undiscoverable')
    expect(unattributable).toContain('do not try to close anything by hand')
    expect(unattributable).toContain('orchestration owner')
    expect(unattributable).toMatch(/residual/)
    expect(unattributable).not.toMatch(/retry worker-release to close it/)
  })

  it('names the pane the request stage proved is mounted instead of the stale snapshot', () => {
    // `pane_mounted` is the receipt for a legacy claim a live pane still backs. Its advice has to be
    // executable: close your own pane (or let it exit), then the claim is corrected and the close
    // becomes reachable. It must NOT borrow the undiscoverable `user_takeover` text, whose premise
    // (no Orca window hosts this pane) is exactly what the mounted pane disproves.
    const mounted = retainedRecovery('ctx_demo', 'pane_mounted', 'undiscoverable')
    expect(mounted).toContain('close that pane yourself')
    expect(mounted).toContain('once no pane is mounted the recorded claim is corrected')
    expect(mounted).not.toContain('do not try to close anything by hand')
  })

  it('does not promise a retry a final worker state can never satisfy', () => {
    // `worker_state_unproven` covers stopped/abandoned workers: release is post-completion cleanup,
    // so the same request answers with this same receipt forever. The old `identity_unproven` text
    // told the caller to retry — advice that could never come true (W11 §4).
    const final = retainedRecovery('ctx_demo', 'worker_state_unproven', 'undiscoverable')
    expect(final).toContain('orchestration owner')
    expect(final).toContain('residual')
    expect(final).toMatch(/retired by settlement|treat the row as retired/)
    expect(final).not.toMatch(/retry/i)
  })

  it('never tells the caller to substitute a bare terminal close', () => {
    const reasons: readonly WorkerTerminalRetainedReason[] = [
      'user_takeover',
      'user_takeover_adopted',
      'pane_mounted',
      'background_surface',
      'identity_unproven',
      'worker_state_unproven',
      'user_requested',
      'no_owned_resource',
      'ownership_transferred',
      'external_terminal',
      'legacy_ambiguous',
      'federation_unsupported'
    ]
    for (const reason of reasons) {
      const text = retainedRecovery('ctx_demo', reason, 'undiscoverable')
      expect(text).toContain('worker-show --dispatch ctx_demo')
      expect(text).not.toMatch(/^\s*orca terminal close/)
    }
    expect(retainedRecovery('ctx_demo', 'user_takeover')).toContain('close that pane yourself')
    expect(retainedRecovery('ctx_demo', 'user_takeover_adopted')).toContain(
      'close that pane yourself'
    )
  })

  it('reports the row label, not the surface, when a pane is taken mid-release', async () => {
    const worker = await h.startSettledWorker()
    recordUndiscoverableSurface(worker.dispatchId)
    const resource = h.db.getWorkerTerminalResourceByOwner(worker.dispatchId)!
    // A pane captured between the request and the archive commit: the row comes back as a takeover
    // recorded by a build that never consulted the surface.
    vi.spyOn(h.db, 'commitWorkerTerminalArchiveForRelease').mockReturnValue({
      ...resource,
      ownership_state: 'user_owned',
      release_state: 'retained',
      retained_reason: 'user_takeover'
    })

    const receipt = await workerReleaseReceipt(h, { dispatch: worker.dispatchId })

    // Why not relabel it `background_surface`: `user_owned` is not releasable, so "retry to close it"
    // would be a promise this row can never honour (R2 §4.1/§4.2).
    expect(receipt).toMatchObject({ state: 'retained', reason: 'user_takeover' })
    expect(receipt.recovery).toContain('orchestration owner')
    expect(h.runtime.closeTerminal).not.toHaveBeenCalled()
  })
})
