import { describe, expect, it } from 'vitest'
import type { AgentCandidateConfig } from '../../shared/agent-quota-routing-types'
import { attributeUsageModel } from './usage-model-attribution'

function candidate(overrides: Partial<AgentCandidateConfig>): AgentCandidateConfig {
  return {
    candidateId: 'cand',
    agent: 'codex',
    profile: 'default',
    poolId: 'pool',
    enabled: true,
    allowedTaskTiers: [],
    taskAffinity: {},
    ...overrides
  }
}

describe('attributeUsageModel (issue #290)', () => {
  it('codex: modelId wins over the launch-profile name', () => {
    const candidates = [
      candidate({
        candidateId: 'codex:pro',
        agent: 'codex',
        profile: 'pro',
        modelId: 'gpt-5.2-codex',
        poolId: 'codex_pro'
      })
    ]
    // The profile name "pro" is not a model id: usage recorded as "pro" must not match.
    expect(
      attributeUsageModel({ agent: 'codex', rawModel: 'pro', candidates }).identityMatch
    ).toBe('none')
    expect(
      attributeUsageModel({ agent: 'codex', rawModel: 'gpt-5.2-codex', candidates })
    ).toMatchObject({ candidateId: 'codex:pro', poolId: 'codex_pro', identityMatch: 'exact' })
  })

  it('devin: an exact recorded id beats the family fallback', () => {
    const candidates = [
      candidate({
        candidateId: 'devin:exact',
        agent: 'devin',
        profile: 'swe-2-flash',
        poolId: 'devin_pool'
      })
    ]
    const result = attributeUsageModel({
      agent: 'devin',
      rawModel: 'swe-2-flash',
      candidates,
      // Even a conflicting family mapping must not override the exact hit.
      resolveFamily: () => 'other-family'
    })
    expect(result).toMatchObject({ candidateId: 'devin:exact', identityMatch: 'exact' })
  })

  it('devin: family fallback fills a miss and is labelled alias, never exact', () => {
    const candidates = [
      candidate({
        candidateId: 'devin:family',
        agent: 'devin',
        profile: 'swe-2-flash',
        poolId: 'devin_pool'
      })
    ]
    const result = attributeUsageModel({
      agent: 'devin',
      rawModel: 'swe-2-flash-2026-08-variant',
      candidates,
      resolveFamily: (model) => (model === 'swe-2-flash-2026-08-variant' ? 'swe-2-flash' : null)
    })
    expect(result).toMatchObject({
      candidateId: 'devin:family',
      poolId: 'devin_pool',
      identityMatch: 'alias'
    })
  })

  it('devin: an ambiguous direct match is not overridden by the family fallback', () => {
    const candidates = [
      candidate({ candidateId: 'devin:a', agent: 'devin', profile: 'm', poolId: 'pool-a' }),
      candidate({ candidateId: 'devin:b', agent: 'devin', profile: 'm', poolId: 'pool-b' })
    ]
    const result = attributeUsageModel({
      agent: 'devin',
      rawModel: 'm',
      candidates,
      resolveFamily: () => 'swe-2-flash'
    })
    expect(result.identityMatch).toBe('ambiguous')
    expect(result.candidateId).toBeNull()
    expect(result.poolId).toBeNull()
  })

  it('codebuddy: built-in x and custom-local:x collide into ambiguity, not a built-in win', () => {
    const candidates = [
      candidate({
        candidateId: 'codebuddy:built-in',
        agent: 'codebuddy',
        profile: 'x',
        poolId: 'pool-builtin'
      }),
      candidate({
        candidateId: 'codebuddy:custom',
        agent: 'codebuddy',
        profile: 'custom-local:x',
        poolId: 'pool-custom'
      })
    ]
    const result = attributeUsageModel({ agent: 'codebuddy', rawModel: 'x', candidates })
    expect(result.identityMatch).toBe('ambiguous')
    expect(result.candidateId).toBeNull()
    expect(result.poolId).toBeNull()
    // The launch spelling still resolves to the custom candidate alone.
    expect(
      attributeUsageModel({ agent: 'codebuddy', rawModel: 'custom-local:x', candidates })
    ).toMatchObject({ candidateId: 'codebuddy:custom', identityMatch: 'exact' })
  })

  it('antigravity: an unrecognized model suffix stays unattributed', () => {
    const candidates = [
      candidate({
        candidateId: 'antigravity:default',
        agent: 'antigravity',
        profile: 'default',
        poolId: 'ag_pool'
      })
    ]
    const result = attributeUsageModel({
      agent: 'antigravity',
      rawModel: 'gemini-4-neon-unknown-suffix',
      candidates
    })
    expect(result).toMatchObject({ candidateId: null, poolId: null, identityMatch: 'none' })
  })

  it('disabled candidates never attribute usage', () => {
    const candidates = [
      candidate({
        candidateId: 'codex:off',
        agent: 'codex',
        modelId: 'gpt-5.2-codex',
        poolId: 'pool',
        enabled: false
      })
    ]
    expect(
      attributeUsageModel({ agent: 'codex', rawModel: 'gpt-5.2-codex', candidates }).identityMatch
    ).toBe('none')
  })
})
