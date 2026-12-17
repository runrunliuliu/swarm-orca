import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ExecutionHostId } from '../../shared/execution-host'
import type { DeliverArchiveRootHost } from './runtime-deliver-archive-root'

const { resolveDeliveryArchiveRootMock } = vi.hoisted(() => ({
  resolveDeliveryArchiveRootMock: vi.fn()
}))

vi.mock('../task-workbench/delivery-archive-root', () => ({
  resolveDeliveryArchiveRoot: resolveDeliveryArchiveRootMock
}))

import { readDeliverArchiveRootForRuntime } from './runtime-deliver-archive-root'

function hostFor(executionHostId: ExecutionHostId): DeliverArchiveRootHost {
  return { resolveRuntimeGitTarget: async () => ({ executionHostId }) }
}

describe('readDeliverArchiveRootForRuntime', () => {
  beforeEach(() => {
    resolveDeliveryArchiveRootMock.mockReset()
    resolveDeliveryArchiveRootMock.mockReturnValue('/archive')
  })

  it('answers the local host archive root for a local execution host', async () => {
    await expect(
      readDeliverArchiveRootForRuntime(hostFor('local'), 'id:repo::/wt')
    ).resolves.toEqual({ archiveRoot: '/archive' })
    expect(resolveDeliveryArchiveRootMock).toHaveBeenCalledTimes(1)
  })

  it('answers null when the host has no archive root configured', async () => {
    resolveDeliveryArchiveRootMock.mockReturnValue(null)

    await expect(
      readDeliverArchiveRootForRuntime(hostFor('local'), 'id:repo::/wt')
    ).resolves.toEqual({ archiveRoot: null })
  })

  it('answers null for a nested SSH execution host without reading env', async () => {
    await expect(
      readDeliverArchiveRootForRuntime(hostFor('ssh:conn-1'), 'id:repo::/wt')
    ).resolves.toEqual({ archiveRoot: null })
    expect(resolveDeliveryArchiveRootMock).not.toHaveBeenCalled()
  })

  it('answers null for an undispatchable runtime: host', async () => {
    await expect(
      readDeliverArchiveRootForRuntime(hostFor('runtime:env-1'), 'id:repo::/wt')
    ).resolves.toEqual({ archiveRoot: null })
    expect(resolveDeliveryArchiveRootMock).not.toHaveBeenCalled()
  })

  it('answers null when the worktree selector cannot be resolved', async () => {
    const host: DeliverArchiveRootHost = {
      resolveRuntimeGitTarget: async () => {
        throw new Error('unknown worktree')
      }
    }

    await expect(readDeliverArchiveRootForRuntime(host, 'id:missing')).resolves.toEqual({
      archiveRoot: null
    })
    expect(resolveDeliveryArchiveRootMock).not.toHaveBeenCalled()
  })
})
