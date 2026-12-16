import { describe, expect, it } from 'vitest'
import type { AgentCandidateConfig } from '../../shared/agent-quota-routing-types'
import {
  evaluateLaunchIdentity,
  evaluateLaunchPathGate,
  matchesDefaultLaunchIdentity
} from './default-launch-path'

function candidate(overrides: Partial<AgentCandidateConfig> = {}): AgentCandidateConfig {
  return {
    candidateId: 'codex:default',
    agent: 'codex',
    profile: 'default',
    modelId: 'gpt-5.2-codex',
    poolId: 'pool_a',
    enabled: true,
    allowedTaskTiers: ['light', 'standard', 'heavy'],
    taskAffinity: {},
    ...overrides
  }
}

const IDENTITY = { profile: 'default', modelId: 'gpt-5.2-codex' }

describe('matchesDefaultLaunchIdentity', () => {
  it('requires the exact quadruple — profile and pinned model', () => {
    expect(matchesDefaultLaunchIdentity(candidate(), IDENTITY)).toBe(true)
    expect(matchesDefaultLaunchIdentity(candidate({ modelId: 'other-model' }), IDENTITY)).toBe(
      false
    )
    expect(matchesDefaultLaunchIdentity(candidate({ profile: 'pro' }), IDENTITY)).toBe(false)
    // A candidate with NO pinned model is not "whatever the default is" — it
    // is a different, unverifiable path.
    expect(
      matchesDefaultLaunchIdentity(candidate({ modelId: undefined }), {
        profile: 'default',
        modelId: 'gpt-5.2-codex'
      })
    ).toBe(false)
  })
})

describe('evaluateLaunchPathGate', () => {
  it('passes a quadruple-verified, non-disabled candidate', () => {
    expect(
      evaluateLaunchPathGate({
        candidate: candidate(),
        identity: IDENTITY,
        disabledCandidateIds: new Set()
      })
    ).toBeNull()
  })

  it('refuses when default evidence is missing or mismatched — unknown never launches', () => {
    expect(
      evaluateLaunchPathGate({
        candidate: candidate(),
        identity: null,
        disabledCandidateIds: new Set()
      })
    ).toBe('launch_path_unverified')
    expect(
      evaluateLaunchPathGate({
        candidate: candidate({ modelId: 'drifted-model' }),
        identity: IDENTITY,
        disabledCandidateIds: new Set()
      })
    ).toBe('launch_path_unverified')
  })

  it('reports disabled paths ahead of verification', () => {
    expect(
      evaluateLaunchPathGate({
        candidate: candidate(),
        identity: IDENTITY,
        disabledCandidateIds: new Set(['codex:default'])
      })
    ).toBe('launch_path_disabled')
  })
})

describe('evaluateLaunchIdentity', () => {
  const expected = { agent: 'codex', poolId: 'pool_a', modelId: 'gpt-5.2-codex' }
  const resolvePoolId = (agent: string, model: string) =>
    agent === 'codex' && model === 'gpt-5.2-codex' ? 'pool_a' : null

  it('verifies when agent, pool and pinned model all match', () => {
    expect(
      evaluateLaunchIdentity({
        observedAgent: 'codex',
        observedModel: 'gpt-5.2-codex',
        expected,
        resolvePoolId
      })
    ).toEqual({ status: 'verified', poolId: 'pool_a' })
  })

  it('is unverified while the status row has not reported a model yet', () => {
    expect(
      evaluateLaunchIdentity({
        observedAgent: 'codex',
        observedModel: null,
        expected,
        resolvePoolId
      })
    ).toEqual({ status: 'unverified' })
  })

  it('mismatches on a known contradictory model even before the agent row lands', () => {
    // A present-but-different model is a contradiction; only absent evidence is
    // pending (issue #317).
    expect(
      evaluateLaunchIdentity({
        observedAgent: null,
        observedModel: 'gpt-5.1-codex',
        expected,
        resolvePoolId
      })
    ).toMatchObject({ status: 'mismatch' })
  })

  it('mismatches on a different agent or a model attributing to another pool', () => {
    expect(
      evaluateLaunchIdentity({
        observedAgent: 'claude',
        observedModel: 'gpt-5.2-codex',
        expected,
        resolvePoolId
      })
    ).toMatchObject({ status: 'mismatch' })
    const twoPools = (_agent: string, model: string) =>
      model === 'gpt-5.2-codex' ? 'pool_a' : model === 'gpt-5.1' ? 'pool_b' : null
    expect(
      evaluateLaunchIdentity({
        observedAgent: 'codex',
        observedModel: 'gpt-5.1',
        expected,
        resolvePoolId: twoPools
      })
    ).toMatchObject({ status: 'mismatch', observedPoolId: 'pool_b' })
  })

  it('mismatches on same-pool model drift', () => {
    const samePool = () => 'pool_a'
    expect(
      evaluateLaunchIdentity({
        observedAgent: 'codex',
        observedModel: 'gpt-5.1-codex',
        expected,
        resolvePoolId: samePool
      })
    ).toMatchObject({ status: 'mismatch', observedPoolId: 'pool_a' })
  })
})
