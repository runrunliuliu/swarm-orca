import { describe, expect, it } from 'vitest'
import type { AgentCandidateConfig } from './agent-quota-routing-types'
import { resolveModelIdentity, type ModelAliasMapping } from './model-identity'

function candidate(overrides: Partial<AgentCandidateConfig>): AgentCandidateConfig {
  return {
    candidateId: 'pi:cand',
    agent: 'pi',
    profile: 'profile',
    poolId: 'pool-1',
    enabled: true,
    allowedTaskTiers: ['light', 'standard', 'heavy'],
    taskAffinity: {},
    ...overrides
  }
}

const PI_TWIN_CANDIDATES: AgentCandidateConfig[] = [
  candidate({
    candidateId: 'pi:a-model-x',
    profile: 'provider-a/model-x',
    poolId: 'pool-a'
  }),
  candidate({
    candidateId: 'pi:b-model-x',
    profile: 'provider-b/model-x',
    poolId: 'pool-b'
  })
]

describe('resolveModelIdentity', () => {
  it('splits same-name models across pi providers into their own pools', () => {
    const a = resolveModelIdentity({
      agent: 'pi',
      rawModel: 'model-x',
      provider: 'provider-a',
      candidates: PI_TWIN_CANDIDATES
    })
    expect(a).toMatchObject({
      candidateId: 'pi:a-model-x',
      poolId: 'pool-a',
      match: 'exact'
    })
    const b = resolveModelIdentity({
      agent: 'pi',
      rawModel: 'model-x',
      provider: 'provider-b',
      candidates: PI_TWIN_CANDIDATES
    })
    expect(b).toMatchObject({ candidateId: 'pi:b-model-x', poolId: 'pool-b', match: 'exact' })
  })

  it('treats the pi profile provider as a constraint even when modelId is bare', () => {
    // The review case: both candidates also carry modelId 'model-x'; the profile's
    // provider must still decide, not degrade into a two-way ambiguity.
    const candidates = PI_TWIN_CANDIDATES.map((entry) => ({ ...entry, modelId: 'model-x' }))
    const resolved = resolveModelIdentity({
      agent: 'pi',
      rawModel: 'model-x',
      provider: 'provider-a',
      candidates
    })
    expect(resolved).toMatchObject({ candidateId: 'pi:a-model-x', poolId: 'pool-a', match: 'exact' })
    // A provider nobody configured stays unattributed rather than guessing.
    const stranger = resolveModelIdentity({
      agent: 'pi',
      rawModel: 'model-x',
      provider: 'provider-c',
      candidates
    })
    expect(stranger).toMatchObject({ candidateId: null, poolId: null, match: 'none' })
  })

  it('does not let a missing provider narrow two candidates into one pool', () => {
    const resolved = resolveModelIdentity({
      agent: 'pi',
      rawModel: 'model-x',
      provider: null,
      candidates: PI_TWIN_CANDIDATES
    })
    expect(resolved.candidateId).toBeNull()
    expect(resolved.poolId).toBeNull()
    expect(resolved.match).toBe('ambiguous')
  })

  it('does not attribute a provider-less observation to the last surviving candidate', () => {
    // Candidate b was deleted; the 50-token turn never recorded a provider, so it
    // may have come from b. Pool-a must not absorb it by elimination.
    const resolved = resolveModelIdentity({
      agent: 'pi',
      rawModel: 'model-x',
      provider: null,
      candidates: [PI_TWIN_CANDIDATES[0]]
    })
    expect(resolved).toMatchObject({
      candidateId: null,
      profile: null,
      poolId: null,
      match: 'ambiguous'
    })
  })

  it('keeps "known pool, unknown candidate" when ambiguous matches share a pool', () => {
    const samePool = PI_TWIN_CANDIDATES.map((entry) => ({ ...entry, poolId: 'pool-shared' }))
    const resolved = resolveModelIdentity({
      agent: 'pi',
      rawModel: 'model-x',
      provider: null,
      candidates: samePool
    })
    expect(resolved).toMatchObject({ candidateId: null, poolId: 'pool-shared', match: 'ambiguous' })
  })

  it('does not split a slash inside another agent\'s literal model id', () => {
    const candidates = [
      candidate({
        agent: 'codebuddy',
        candidateId: 'codebuddy:qwen',
        profile: 'cn-credits',
        modelId: 'qwen/qwen3-max',
        poolId: 'pool-cn'
      })
    ]
    const resolved = resolveModelIdentity({
      agent: 'codebuddy',
      rawModel: 'qwen/qwen3-max',
      provider: null,
      candidates
    })
    expect(resolved).toMatchObject({
      candidateId: 'codebuddy:qwen',
      poolId: 'pool-cn',
      match: 'exact'
    })
  })

  it('prefers the exact recorded id over an alias and collects alias conflicts', () => {
    const candidates = [
      candidate({
        agent: 'codex',
        candidateId: 'codex:real',
        profile: 'default',
        modelId: 'model-x',
        poolId: 'pool-codex'
      })
    ]
    const aliases: ModelAliasMapping[] = [
      { alias: 'model-x', modelId: 'other-id' },
      { alias: 'model-x', modelId: 'another-id' }
    ]
    // Exact hit wins; the conflicting aliases are never consulted.
    const exact = resolveModelIdentity({
      agent: 'codex',
      rawModel: 'model-x',
      candidates,
      aliases
    })
    expect(exact).toMatchObject({ candidateId: 'codex:real', match: 'exact', modelId: 'model-x' })
    // With no exact candidate, two aliases disagreeing is ambiguous, not first-wins.
    const conflicted = resolveModelIdentity({
      agent: 'codex',
      rawModel: 'alias-name',
      candidates,
      aliases: [
        { alias: 'alias-name', modelId: 'model-x' },
        { alias: 'alias-name', modelId: 'model-y' }
      ]
    })
    expect(conflicted.match).toBe('ambiguous')
    expect(conflicted.candidateId).toBeNull()
  })

  it('resolves through a single verified alias and reports the basis', () => {
    const candidates = [
      candidate({
        agent: 'devin',
        candidateId: 'devin:family',
        profile: 'swe-2-flash',
        modelId: 'swe-2-flash-2026-01',
        poolId: 'pool-devin'
      })
    ]
    const resolved = resolveModelIdentity({
      agent: 'devin',
      rawModel: 'swe-2-flash-variant-high',
      candidates,
      aliases: [{ alias: 'swe-2-flash-variant-high', modelId: 'swe-2-flash-2026-01' }]
    })
    expect(resolved).toMatchObject({
      candidateId: 'devin:family',
      poolId: 'pool-devin',
      match: 'alias',
      modelId: 'swe-2-flash-2026-01'
    })
  })

  it('scopes matching to the agent and keeps missing data distinct from conflict', () => {
    const wrongAgent = resolveModelIdentity({
      agent: 'codex',
      rawModel: 'model-x',
      provider: 'provider-a',
      candidates: PI_TWIN_CANDIDATES
    })
    expect(wrongAgent).toMatchObject({ match: 'none', candidateId: null, poolId: null })
    const empty = resolveModelIdentity({ agent: 'pi', rawModel: null, candidates: PI_TWIN_CANDIDATES })
    expect(empty).toMatchObject({ match: 'none', modelId: null })
  })
})
