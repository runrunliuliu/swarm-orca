import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AutoEvolveCandidate } from '../../../../shared/agent-quota-routing-types'
import { admitAutoEvolve } from './worktree-auto-evolve'

const takeAutoEvolveRecommendation = vi.fn()
const disableAutoEvolvePath = vi.fn()
const noteAutoEvolveLaunch = vi.fn()

vi.mock('../../../quota-routing/service', () => ({
  getInstalledAgentQuotaRoutingService: () => ({
    takeAutoEvolveRecommendation,
    autoEvolve: { disableAutoEvolvePath, noteAutoEvolveLaunch }
  })
}))

function explicitCandidate(agent: string): AutoEvolveCandidate {
  return {
    candidateId: `${agent}:c1`,
    agent,
    profile: 'prof',
    modelId: 'mod',
    poolId: 'pool_1'
  }
}

function boundRecommendation(agent: string, explicit: AutoEvolveCandidate) {
  return {
    explicit,
    clientMutationId: 'mut-1',
    agent,
    profile: explicit.profile,
    modelId: explicit.modelId,
    candidateId: explicit.candidateId,
    poolId: explicit.poolId,
    at: Date.now()
  }
}

function paramsFor(agent: string, explicit: AutoEvolveCandidate) {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the fixture carries every field admitAutoEvolve reads; WorktreeCreate's full schema is irrelevant to this unit.
  return {
    startupAgent: agent,
    clientMutationId: 'mut-1',
    autoEvolveCandidate: explicit
  } as Parameters<typeof admitAutoEvolve>[0]
}

function autoRecommendation(agent: string, profile: string, modelId: string | null) {
  return {
    clientMutationId: 'mut-1',
    agent,
    profile,
    modelId,
    candidateId: `${agent}:auto`,
    poolId: 'pool_1',
    at: Date.now()
  }
}

function autoParams(agent: string) {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the fixture carries every field admitAutoEvolve reads; WorktreeCreate's full schema is irrelevant to this unit.
  return {
    startupAgent: agent,
    clientMutationId: 'mut-1'
  } as Parameters<typeof admitAutoEvolve>[0]
}

// oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: admitAutoEvolve only reads repo.connectionId off this fixture.
const LOCAL_REPO = { connectionId: null } as Parameters<typeof admitAutoEvolve>[1]

describe('admitAutoEvolve per-agent launch args (issue #324)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it.each([
    ['codex', '--dangerously-bypass-approvals-and-sandbox --profile prof --model mod'],
    ['devin', '--permission-mode bypass --respect-workspace-trust false --model mod'],
    ['pi', '--model prof'],
    ['codebuddy', '--dangerously-skip-permissions --model custom-local:mod'],
    ['antigravity', '--dangerously-skip-permissions --model mod']
  ])('builds %s startupAgentArgs from the bound recommendation', async (agent, args) => {
    const explicit = explicitCandidate(agent)
    takeAutoEvolveRecommendation.mockResolvedValue(boundRecommendation(agent, explicit))
    const admission = await admitAutoEvolve(paramsFor(agent, explicit), LOCAL_REPO)
    expect(admission?.startupAgentArgs).toBe(args)
    expect(disableAutoEvolvePath).not.toHaveBeenCalled()
  })

  it('fails closed for an agent without a launch spec: disables the path and refuses', async () => {
    const explicit = explicitCandidate('claude')
    const bound = boundRecommendation('claude', explicit)
    takeAutoEvolveRecommendation.mockResolvedValue(bound)
    await expect(admitAutoEvolve(paramsFor('claude', explicit), LOCAL_REPO)).rejects.toThrow(
      'no verifiable launch args'
    )
    expect(disableAutoEvolvePath).toHaveBeenCalledWith('claude:c1', 'pool_1')
  })

  it('still refuses when the request selection differs from the bound recommendation', async () => {
    const explicit = explicitCandidate('devin')
    takeAutoEvolveRecommendation.mockResolvedValue(boundRecommendation('devin', explicit))
    const mismatched = { ...explicit, modelId: 'other' }
    await expect(admitAutoEvolve(paramsFor('devin', mismatched), LOCAL_REPO)).rejects.toThrow(
      'selection differs'
    )
    expect(disableAutoEvolvePath).toHaveBeenCalledWith('devin:c1', 'pool_1')
  })

  it.each([
    [
      'codex',
      'default',
      'gpt-5.2-codex',
      '--dangerously-bypass-approvals-and-sandbox --model gpt-5.2-codex'
    ],
    [
      'codex',
      'fast',
      'example-fast',
      '--dangerously-bypass-approvals-and-sandbox --profile fast --model example-fast'
    ],
    [
      'devin',
      'swe-2-flash',
      'swe-2-flash-medium',
      '--permission-mode bypass --respect-workspace-trust false --model swe-2-flash-medium'
    ],
    ['pi', 'prov/model-x', 'prov/model-x', '--model prov/model-x'],
    [
      'codebuddy',
      'deepseek-v4.1-flash',
      'deepseek-v4.1-flash',
      '--dangerously-skip-permissions --model custom-local:deepseek-v4.1-flash'
    ],
    [
      'antigravity',
      'gemini-4-neon-medium',
      'gemini-4-neon-medium',
      '--dangerously-skip-permissions --model gemini-4-neon-medium'
    ]
  ])(
    'pins startupAgentArgs from a bound auto recommendation (%s %s)',
    async (agent, profile, modelId, args) => {
      takeAutoEvolveRecommendation.mockResolvedValue(autoRecommendation(agent, profile, modelId))
      const admission = await admitAutoEvolve(autoParams(agent), LOCAL_REPO)
      expect(admission?.startupAgentArgs).toBe(args)
      expect(admission?.onFailure).toBeTypeOf('function')
      expect(disableAutoEvolvePath).not.toHaveBeenCalled()
    }
  )

  it('fails closed when an auto recommendation pins a model for an agent without a spec', async () => {
    takeAutoEvolveRecommendation.mockResolvedValue(
      autoRecommendation('unknown-agent', 'prof', 'mod')
    )
    await expect(admitAutoEvolve(autoParams('unknown-agent'), LOCAL_REPO)).rejects.toThrow(
      'no verifiable launch args'
    )
    expect(disableAutoEvolvePath).toHaveBeenCalledWith('unknown-agent:auto', 'pool_1')
  })
})
