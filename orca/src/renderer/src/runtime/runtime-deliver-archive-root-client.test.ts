import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { TaskWorkbenchDeliverArchiveRootResult } from '../../../shared/task-workbench-deliver-archive'

const callRuntimeRpc = vi.hoisted(() => vi.fn())
const resolveRoute = vi.hoisted(() => vi.fn())

vi.mock('./runtime-rpc-client', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return { ...actual, callRuntimeRpc: (...args: unknown[]) => callRuntimeRpc(...args) }
})

vi.mock('@/lib/worktree-operation-route', () => ({
  resolveWorktreeOperationRouteResult: (...args: unknown[]) => resolveRoute(...args)
}))

vi.mock('@/store', () => ({
  useAppStore: { getState: () => ({}) }
}))

const { readTaskWorkbenchDeliverArchiveRoot } = await import(
  './runtime-deliver-archive-root-client'
)

const ANSWER: TaskWorkbenchDeliverArchiveRootResult = { archiveRoot: '/archive' }

function resolvedRoute(executionHostId: string | null) {
  resolveRoute.mockReturnValue({
    kind: 'resolved',
    route: { executionHostId, runtimeEnvironmentId: null }
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  callRuntimeRpc.mockResolvedValue(ANSWER)
})

describe('readTaskWorkbenchDeliverArchiveRoot', () => {
  it('reads the local host through runtime.call with the worktree selector', async () => {
    resolvedRoute('local')

    await expect(readTaskWorkbenchDeliverArchiveRoot('repo::/wt')).resolves.toBe('/archive')
    expect(callRuntimeRpc).toHaveBeenCalledWith(
      { kind: 'local' },
      'taskWorkbench.deliverArchiveRoot',
      { worktree: 'id:repo::/wt' },
      { timeoutMs: 15_000 }
    )
  })

  it('routes a paired runtime worktree to its own environment', async () => {
    resolvedRoute('runtime:env-1')

    await expect(readTaskWorkbenchDeliverArchiveRoot('repo::/wt')).resolves.toBe('/archive')
    expect(callRuntimeRpc).toHaveBeenCalledWith(
      { kind: 'environment', environmentId: 'env-1' },
      'taskWorkbench.deliverArchiveRoot',
      { worktree: 'id:repo::/wt' },
      { timeoutMs: 15_000 }
    )
  })

  it('answers null for a direct-SSH host without any RPC', async () => {
    resolvedRoute('ssh:conn-1')

    await expect(readTaskWorkbenchDeliverArchiveRoot('repo::/wt')).resolves.toBeNull()
    expect(callRuntimeRpc).not.toHaveBeenCalled()
  })

  it('answers null when the worktree route cannot be resolved', async () => {
    resolveRoute.mockReturnValue({ kind: 'missing' })

    await expect(readTaskWorkbenchDeliverArchiveRoot('repo::/wt')).resolves.toBeNull()
    expect(callRuntimeRpc).not.toHaveBeenCalled()
  })

  it('answers null when the resolved route has no execution host', async () => {
    resolvedRoute(null)

    await expect(readTaskWorkbenchDeliverArchiveRoot('repo::/wt')).resolves.toBeNull()
    expect(callRuntimeRpc).not.toHaveBeenCalled()
  })

  it('passes through a null archiveRoot as null', async () => {
    resolvedRoute('local')
    callRuntimeRpc.mockResolvedValue({ archiveRoot: null })

    await expect(readTaskWorkbenchDeliverArchiveRoot('repo::/wt')).resolves.toBeNull()
  })

  it('answers null when the host predates the method or the call fails', async () => {
    resolvedRoute('runtime:env-1')
    callRuntimeRpc.mockRejectedValue(new Error('method_not_found'))

    await expect(readTaskWorkbenchDeliverArchiveRoot('repo::/wt')).resolves.toBeNull()
  })
})
