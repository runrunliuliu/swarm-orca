import { describe, expect, it, vi } from 'vitest'
import { RpcDispatcher } from '../dispatcher'
import type { OrcaRuntimeService } from '../../orca-runtime'
import { WORKTREE_METHODS } from './worktree'

const disablePath = vi.hoisted(() => vi.fn())
const named = {
  candidateId: 'codex:fast',
  agent: 'codex',
  profile: 'fast',
  modelId: 'example-fast',
  poolId: 'monthly'
}
vi.mock('../../../quota-routing/service', () => ({
  getInstalledAgentQuotaRoutingService: () => ({
    takeAutoEvolveRecommendation: async (id: string) =>
      id === 'named'
        ? { ...named, explicit: named }
        : { agent: 'codex', candidateId: 'default', poolId: 'monthly' },
    autoEvolve: { disableAutoEvolvePath: disablePath, noteAutoEvolveLaunch: vi.fn() }
  })
}))

const repo = {
  id: 'repo-1',
  path: '/workspace/repo',
  displayName: 'repo',
  badgeColor: '#000',
  addedAt: 1,
  kind: 'git' as const
}

describe('worktree.create launch source', () => {
  function setup(receipt: object = { worktree: { id: 'wt-1' } }) {
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the fixture implements every runtime method worktree.create reaches for a create with no provenance request.
    const runtime = {
      getRuntimeId: () => 'test-runtime',
      dedupeWorktreeCreate: <T>(_repo: string, _id: string | undefined, run: () => Promise<T>) =>
        run(),
      showRepo: vi.fn().mockResolvedValue(repo),
      createManagedWorktree: vi.fn().mockResolvedValue(receipt)
    } as unknown as OrcaRuntimeService
    const dispatcher = new RpcDispatcher({ runtime, methods: WORKTREE_METHODS })
    return { dispatcher, runtime }
  }

  it('preserves a mismatched create receipt but disables its automatic path', async () => {
    const receipt = {
      worktree: { id: 'wt-1', createdWithAgent: 'claude' },
      startupTerminal: { spawned: true, handle: 'term_test' }
    }
    const { dispatcher } = setup(receipt)
    const response = await dispatcher.dispatch({
      id: 'req-2',
      authToken: 'tok',
      method: 'worktree.create',
      params: {
        repo: 'repo-1',
        name: 'refill',
        startupAgent: 'codex',
        launchSource: 'auto_evolve',
        clientMutationId: 'refill-1'
      }
    })
    expect(response).toMatchObject({ ok: true, result: receipt })
    expect(disablePath).toHaveBeenCalledWith('default', 'monthly')
  })

  it('launches only the bound selection and withholds its receipt on a missing spawn', async () => {
    const { dispatcher, runtime } = setup({
      worktree: { id: 'wt-1', createdWithAgent: 'codex' },
      startupTerminal: { spawned: true, handle: 'term_test' }
    })
    const request = {
      id: 'req-3',
      authToken: 'tok',
      method: 'worktree.create',
      params: {
        repo: 'repo-1',
        name: 'refill',
        startupAgent: 'codex',
        launchSource: 'auto_evolve',
        clientMutationId: 'named',
        autoEvolveCandidate: named
      }
    }
    const changed = { ...request.params, autoEvolveCandidate: { ...named, profile: 'other' } }
    expect(await dispatcher.dispatch({ ...request, params: changed })).toMatchObject({ ok: false })
    expect(runtime.createManagedWorktree).not.toHaveBeenCalled()
    expect(await dispatcher.dispatch(request)).toMatchObject({
      ok: true,
      result: { launchReceipt: named }
    })
    expect(runtime.createManagedWorktree).toHaveBeenCalledWith(
      expect.objectContaining({
        startupAgentArgs:
          '--dangerously-bypass-approvals-and-sandbox --profile fast --model example-fast'
      })
    )
    const missing = await setup().dispatcher.dispatch(request)
    expect(missing).toMatchObject({ ok: true })
    expect(missing).not.toHaveProperty('result.launchReceipt')
  })

  it('hands the surface that asked for a startup agent to the runtime', async () => {
    const { dispatcher, runtime } = setup()
    // An open label: a surface this host has never heard of must not refuse the create.
    for (const launchSource of ['cli', 'a_surface_added_later']) {
      const response = await dispatcher.dispatch({
        id: 'req-1',
        authToken: 'tok',
        method: 'worktree.create',
        params: { repo: 'repo-1', name: 'agent-startup', startupAgent: 'codex', launchSource }
      })
      expect(response).toMatchObject({ ok: true })
      expect(runtime.createManagedWorktree).toHaveBeenLastCalledWith(
        expect.objectContaining({ startupAgent: 'codex', startupLaunchSource: launchSource })
      )
    }
  })
})
