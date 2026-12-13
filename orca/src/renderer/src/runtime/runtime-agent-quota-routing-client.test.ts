import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { QuotaRoutingCandidatesResult } from '../../../shared/agent-quota-routing-types'
import type { RuntimeGitContext } from './runtime-git-client-context'

const callRuntimeRpc = vi.hoisted(() => vi.fn())

vi.mock('./runtime-rpc-client', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return { ...actual, callRuntimeRpc: (...args: unknown[]) => callRuntimeRpc(...args) }
})

const { readRuntimeAgentQuotaRoutingCandidates } = await import(
  './runtime-agent-quota-routing-client'
)

const LOADED: QuotaRoutingCandidatesResult = {
  status: 'loaded',
  candidates: [
    { candidateId: 'codex:default', agent: 'codex', profile: 'default', enabled: true }
  ]
}

const listCandidates = vi.fn()

function context(overrides: Partial<RuntimeGitContext> = {}): RuntimeGitContext {
  return {
    settings: { activeRuntimeEnvironmentId: null },
    worktreeId: 'repo::/wt',
    worktreePath: '/wt',
    ...overrides
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  listCandidates.mockResolvedValue(LOADED)
  vi.stubGlobal('window', {
    api: { quotaRouting: { listCandidates } }
  })
})

describe('readRuntimeAgentQuotaRoutingCandidates', () => {
  it('reads the local host through quotaRouting IPC', async () => {
    await expect(readRuntimeAgentQuotaRoutingCandidates(context())).resolves.toBe(LOADED)
    expect(listCandidates).toHaveBeenCalledTimes(1)
    expect(callRuntimeRpc).not.toHaveBeenCalled()
  })

  it('reports unsupported when the preload predates the bridge', async () => {
    vi.stubGlobal('window', { api: { quotaRouting: {} } })

    await expect(readRuntimeAgentQuotaRoutingCandidates(context())).resolves.toEqual({
      status: 'unsupported',
      candidates: []
    })
    expect(callRuntimeRpc).not.toHaveBeenCalled()
  })

  it('never borrows the desktop list for an SSH workspace', async () => {
    await expect(
      readRuntimeAgentQuotaRoutingCandidates(context({ connectionId: 'ssh-1' }))
    ).resolves.toEqual({ status: 'unsupported', candidates: [] })
    expect(listCandidates).not.toHaveBeenCalled()
    expect(callRuntimeRpc).not.toHaveBeenCalled()
  })

  it('routes a paired runtime through agent.quota.listCandidates RPC', async () => {
    callRuntimeRpc.mockResolvedValue(LOADED)

    await expect(
      readRuntimeAgentQuotaRoutingCandidates(
        context({ settings: { activeRuntimeEnvironmentId: 'env-1' } })
      )
    ).resolves.toBe(LOADED)
    expect(callRuntimeRpc).toHaveBeenCalledWith(
      { kind: 'environment', environmentId: 'env-1' },
      'agent.quota.listCandidates',
      { worktree: 'id:repo::/wt' },
      { timeoutMs: 15_000 }
    )
    expect(listCandidates).not.toHaveBeenCalled()
  })

  it('reports unsupported without a worktree selector on a paired runtime', async () => {
    await expect(
      readRuntimeAgentQuotaRoutingCandidates(
        context({
          settings: { activeRuntimeEnvironmentId: 'env-1' },
          worktreeId: null
        })
      )
    ).resolves.toEqual({ status: 'unsupported', candidates: [] })
    expect(callRuntimeRpc).not.toHaveBeenCalled()
  })

  it('maps method_not_found from an old host to unsupported', async () => {
    callRuntimeRpc.mockRejectedValue({ code: 'method_not_found', message: 'Unknown method' })

    await expect(
      readRuntimeAgentQuotaRoutingCandidates(
        context({ settings: { activeRuntimeEnvironmentId: 'env-1' } })
      )
    ).resolves.toEqual({ status: 'unsupported', candidates: [] })
  })

  it('maps timeouts and transport failures to a retryable error', async () => {
    callRuntimeRpc.mockRejectedValue(new Error('runtime call timed out'))

    const result = await readRuntimeAgentQuotaRoutingCandidates(
      context({ settings: { activeRuntimeEnvironmentId: 'env-1' } })
    )

    expect(result.status).toBe('error')
    expect(result.error).toContain('timed out')
    expect(result.candidates).toEqual([])
  })

  it('maps a rejected local IPC read to error, never to another host', async () => {
    listCandidates.mockRejectedValue(new Error('ipc failed'))

    const result = await readRuntimeAgentQuotaRoutingCandidates(context())

    expect(result.status).toBe('error')
    expect(result.candidates).toEqual([])
  })
})
