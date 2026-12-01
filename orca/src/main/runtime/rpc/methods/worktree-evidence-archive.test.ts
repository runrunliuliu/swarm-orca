import { describe, expect, it, vi } from 'vitest'
import { RpcDispatcher } from '../dispatcher'
import type { RpcRequest } from '../core'
import type { OrcaRuntimeService } from '../../orca-runtime'
import { WORKTREE_METHODS } from './worktree'

function makeRequest(method: string, params?: unknown): RpcRequest {
  return { id: 'req-1', authToken: 'tok', method, params }
}

// The declared evidence archive (issue #109) is forwarded, not interpreted: the store applies it
// on the one metadata write path so no second producer of the binding set appears.
describe('worktree.set evidence archive', () => {
  it('forwards a declared directory and rejects a relative path', async () => {
    const runtime = {
      getRuntimeId: () => 'test-runtime',
      updateManagedWorktreeMeta: vi.fn().mockResolvedValue({ id: 'wt-1' })
    } as unknown as OrcaRuntimeService
    const dispatcher = new RpcDispatcher({ runtime, methods: WORKTREE_METHODS })

    expect(
      await dispatcher.dispatch(
        makeRequest('worktree.set', {
          worktree: 'id:wt-1',
          evidenceArchive: { state: 'directory', path: '/archive/issue-31', declaredAt: 1_000 }
        })
      )
    ).toMatchObject({ ok: true })
    expect(runtime.updateManagedWorktreeMeta).toHaveBeenCalledWith(
      'id:wt-1',
      expect.objectContaining({
        evidenceArchive: { state: 'directory', path: '/archive/issue-31', declaredAt: 1_000 }
      })
    )

    // A relative path is not a locator anyone can follow from another workspace.
    expect(
      await dispatcher.dispatch(
        makeRequest('worktree.set', {
          worktree: 'id:wt-1',
          evidenceArchive: { state: 'directory', path: 'archive/issue-31', declaredAt: 1 }
        })
      )
    ).toMatchObject({ ok: false })
  })

  it('applies the same declaration rules the CLI does, and keeps verifiedAt writer-null', async () => {
    const runtime = {
      getRuntimeId: () => 'test-runtime',
      updateManagedWorktreeMeta: vi.fn().mockResolvedValue({ id: 'wt-1' })
    } as unknown as OrcaRuntimeService
    const dispatcher = new RpcDispatcher({ runtime, methods: WORKTREE_METHODS })

    // A Windows host can declare its archive; a multi-line reason cannot be read back as one line,
    // and a writer must not assert a verification it did not perform.
    expect(
      await dispatcher.dispatch(
        makeRequest('worktree.set', {
          worktree: 'id:wt-1',
          evidenceArchive: { state: 'directory', path: 'C:\\archive\\issue-31', declaredAt: 1 }
        })
      )
    ).toMatchObject({ ok: true })
    for (const evidenceArchive of [
      { state: 'none', reason: 'two\nlines', declaredAt: 1 },
      { state: 'directory', path: '/archive/issue-31', declaredAt: 1, verifiedAt: 2 }
    ]) {
      expect(
        await dispatcher.dispatch(
          makeRequest('worktree.set', { worktree: 'id:wt-1', evidenceArchive })
        )
      ).toMatchObject({ ok: false })
    }
  })
})
