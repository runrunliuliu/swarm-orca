import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ExecutionHostId } from '../../shared/execution-host'
import type { QuotaRoutingCandidatesResult } from '../../shared/agent-quota-routing-types'
import type { QuotaRoutingCandidatesHost } from './runtime-quota-routing-candidates'

const { getInstalledServiceMock } = vi.hoisted(() => ({
  getInstalledServiceMock: vi.fn()
}))

vi.mock('../quota-routing/service', () => ({
  getInstalledAgentQuotaRoutingService: getInstalledServiceMock
}))

import { readQuotaRoutingCandidatesForRuntime } from './runtime-quota-routing-candidates'

const LOADED: QuotaRoutingCandidatesResult = {
  status: 'loaded',
  candidates: [
    { candidateId: 'codex:default', agent: 'codex', profile: 'default', enabled: true }
  ]
}

function hostFor(executionHostId: ExecutionHostId): QuotaRoutingCandidatesHost {
  return { resolveRuntimeGitTarget: async () => ({ executionHostId }) }
}

describe('readQuotaRoutingCandidatesForRuntime', () => {
  beforeEach(() => {
    getInstalledServiceMock.mockReset()
  })

  it('answers from the installed service for a local execution host', async () => {
    const listCandidates = vi.fn(() => LOADED)
    getInstalledServiceMock.mockReturnValue({ listCandidates })

    await expect(
      readQuotaRoutingCandidatesForRuntime(hostFor('local'), 'id:repo::/wt')
    ).resolves.toBe(LOADED)
    expect(listCandidates).toHaveBeenCalledTimes(1)
  })

  it('reports missing when the host has no routing service installed', async () => {
    getInstalledServiceMock.mockReturnValue(null)

    await expect(
      readQuotaRoutingCandidatesForRuntime(hostFor('local'), 'id:repo::/wt')
    ).resolves.toEqual({ status: 'missing', candidates: [] })
  })

  it('reports unsupported for a nested SSH execution host', async () => {
    getInstalledServiceMock.mockReturnValue({ listCandidates: vi.fn(() => LOADED) })

    await expect(
      readQuotaRoutingCandidatesForRuntime(hostFor('ssh:conn-1'), 'id:repo::/wt')
    ).resolves.toEqual({ status: 'unsupported', candidates: [] })
  })

  it('reports unsupported for an undispatchable runtime: host', async () => {
    getInstalledServiceMock.mockReturnValue({ listCandidates: vi.fn(() => LOADED) })

    await expect(
      readQuotaRoutingCandidatesForRuntime(hostFor('runtime:env-1'), 'id:repo::/wt')
    ).resolves.toEqual({ status: 'unsupported', candidates: [] })
  })

  it('reports error when the worktree selector cannot be resolved', async () => {
    const host: QuotaRoutingCandidatesHost = {
      resolveRuntimeGitTarget: async () => {
        throw new Error('unknown worktree')
      }
    }

    const result = await readQuotaRoutingCandidatesForRuntime(host, 'id:missing')

    expect(result.status).toBe('error')
    expect(result.error).toContain('unknown worktree')
    expect(result.candidates).toEqual([])
  })
})
