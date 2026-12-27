import { describe, expect, it } from 'vitest'
import type {
  AgentCandidateConfig,
  QuotaPoolConfig,
  QuotaRoutingStatus
} from '../../../../shared/agent-quota-routing-types'
import type { AutoEvolveLiveConfig, AutoEvolveLiveSnapshot } from '../../../../shared/auto-evolve-center-types'
import {
  authorizationPill,
  formatExpiry,
  grossThreshold,
  REASONING_FALLBACK,
  reviewerRoutingSelection
} from './discovery-config-model'

function config(overrides: Partial<AutoEvolveLiveConfig> = {}): AutoEvolveLiveConfig {
  return {
    schemaVersion: 1,
    paused: false,
    authorization: {
      repo: 'example/project',
      enabled: true,
      paused: false,
      authorizedAt: 1_800_000_000_000,
      expiresAt: 1_800_000_000_000 + 30 * 86_400_000,
      dailyCap: 2,
      kinds: { failure: true, efficiency: true }
    },
    github: { repo: 'example/project' },
    reviewer: {
      agent: 'codex',
      model: null,
      reasoningEffort: 'high',
      timeoutSeconds: 300,
      rounds: 2,
      maxRevisions: 2,
      command: ['python3', '-B', 'auto_evolve_reviewer_adapter.py']
    },
    efficiency: {
      policy: { version: '1', period: '7d', primaryMetric: 'time', unit: 'minutes', floor: 30 },
      newCosts: {
        development: { value: 30, unit: 'minutes', basis: 'estimate' },
        analysis: { value: 5, unit: 'minutes', basis: 'estimate' },
        review: { value: 10, unit: 'minutes', basis: 'estimate' },
        maintenance: { value: 5, unit: 'minutes', basis: 'estimate' }
      },
      qualityRisk: {
        verificationPlan: [],
        checks: { acceptanceCriteria: true, relatedRegression: true, noQualityDecline: true }
      }
    },
    triage: { labels: ['auto-discovered', 'needs-triage'], requireTriaged: true },
    sources: {
      sessionRoots: { pi: [], codex: [], 'codex-ark': [], trae: [], agy: [], devin: [] },
      discoverSessions: true,
      sessionScope: 'repository',
      allowedRepos: ['example/project']
    },
    ...overrides
  }
}

function candidate(overrides: Partial<AgentCandidateConfig> = {}): AgentCandidateConfig {
  return {
    candidateId: 'codex:fast',
    agent: 'codex',
    profile: 'fast',
    modelId: 'gpt-6.2-sol',
    reasoningEffort: 'high',
    poolId: 'pool-a',
    enabled: true,
    allowedTaskTiers: ['light', 'standard', 'heavy'],
    taskAffinity: { light: 70, standard: 80, heavy: 90 },
    ...overrides
  }
}

function routingStatus(
  candidates: AgentCandidateConfig[],
  poolIds: string[] = ['pool-a']
): QuotaRoutingStatus {
  const pools = poolIds.map((poolId) => {
    const config: QuotaPoolConfig = {
      poolId,
      label: poolId,
      kind: 'window',
      costTier: 'subscription',
      maxConcurrency: 2,
      defaultCooldownSec: 120
    }
    return {
      config,
      snapshot: {
        poolId,
        observedAt: 0,
        source: 'live_quota' as const,
        isStale: false,
        primaryWindow: null,
        secondaryWindow: null,
        localBudgetUsedPercent: null,
        activeInFlight: 0,
        cooldownUntil: null,
        cooldownReason: null,
        recentErrorCount: 0
      }
    }
  })
  return {
    configPath: '',
    configLoaded: true,
    configError: null,
    poolCount: pools.length,
    candidateCount: candidates.length,
    pools,
    candidates
  }
}

function snapshot(configValue: AutoEvolveLiveConfig, state: 'active' | 'expired' | 'paused' | 'disabled'): AutoEvolveLiveSnapshot {
  return {
    configured: true,
    config: configValue,
    meta: {
      authorization: {
        state,
        effective: state === 'active',
        remainingDays: state === 'active' ? 30 : 0,
        expiresAt: configValue.authorization.expiresAt,
        authorizedAt: configValue.authorization.authorizedAt
      },
      usage: { day: '2026-12-18', used: 1, failure: 1, efficiency: 0, cap: 2, remaining: 1 },
      repo: configValue.authorization.repo,
      sources: [],
      grossThreshold: 80,
      costsKnown: true,
      formula: 'net = ...',
      hostConfigName: 'auto-evolve-host.json'
    },
    recent: { runs: [], latest: null }
  }
}

describe('discovery-config-model', () => {
  it('computes the gross threshold as floor plus all known newCosts', () => {
    expect(grossThreshold(config())).toBe(80)
    const unknown = config()
    unknown.efficiency.newCosts.development = 'unknown'
    expect(grossThreshold(unknown)).toBeNull()
  })

  it('sources reviewer options from heavy-tier quota-routing candidates', () => {
    const status = routingStatus([
      candidate(),
      candidate({
        candidateId: 'codex:light',
        profile: 'lite',
        modelId: 'gpt-lite',
        allowedTaskTiers: ['light', 'standard']
      }),
      candidate({ candidateId: 'codex:off', enabled: false, modelId: 'gpt-off' }),
      candidate({
        candidateId: 'claude:sonnet',
        agent: 'claude',
        profile: 'sonnet',
        modelId: 'claude-sonnet'
      }),
      candidate({
        candidateId: 'pi:official-deep',
        agent: 'pi',
        profile: 'deepseek/deepseek-reasoner',
        modelId: 'deepseek/deepseek-reasoner',
        reasoningEffort: 'xhigh'
      })
    ])
    const selection = reviewerRoutingSelection(status)
    expect(selection.agents.map((agent) => agent.id)).toEqual([
      'codex',
      'pi',
      'devin',
      'codebuddy',
      'antigravity',
      'trae'
    ])
    expect(selection.modelsFor('codex')).toEqual([{ id: 'gpt-6.2-sol', label: 'gpt-6.2-sol' }])
    expect(selection.modelsFor('pi')).toEqual([
      { id: 'deepseek/deepseek-reasoner', label: 'deepseek/deepseek-reasoner' }
    ])
    expect(selection.modelsFor('claude')).toEqual([])
    expect(selection.effortsFor('codex', null)).toEqual([{ id: 'high', label: 'High' }])
    expect(selection.effortsFor('pi', 'deepseek/deepseek-reasoner')).toEqual([
      { id: 'xhigh', label: 'Extra high' }
    ])
    expect(selection.effortsFor('devin', null).map((option) => option.id)).toEqual(
      REASONING_FALLBACK.map((option) => option.id)
    )
  })

  it('degrades to launch-spec agents with agent-default-only models without routing status', () => {
    const selection = reviewerRoutingSelection(null)
    expect(selection.agents.map((agent) => agent.id)).toEqual([
      'codex',
      'devin',
      'pi',
      'codebuddy',
      'antigravity',
      'trae'
    ])
    expect(selection.modelsFor('codex')).toEqual([])
    expect(selection.effortsFor('codex', null).map((option) => option.id)).toEqual(
      REASONING_FALLBACK.map((option) => option.id)
    )
  })

  it('maps codebuddy candidates to custom-local launch ids only for confirmed local models', () => {
    const status = routingStatus([
      candidate({
        candidateId: 'codebuddy:deep',
        agent: 'codebuddy',
        profile: 'deepseek-v4.1-flash',
        modelId: 'deepseek-v4.1-flash'
      })
    ])
    expect(reviewerRoutingSelection(status).modelsFor('codebuddy')).toEqual([
      { id: 'deepseek-v4.1-flash', label: 'deepseek-v4.1-flash' }
    ])
    expect(
      reviewerRoutingSelection(status, new Set(['deepseek-v4.1-flash'])).modelsFor('codebuddy')
    ).toEqual([{ id: 'custom-local:deepseek-v4.1-flash', label: 'custom-local:deepseek-v4.1-flash' }])
  })

  it('labels authorization states and formats expiry dates', () => {
    const active = snapshot(config(), 'active')
    expect(authorizationPill(active)).toEqual({ tone: 'green', label: 'Authorized · not paused' })
    expect(authorizationPill(snapshot(config(), 'expired')).tone).toBe('red')
    expect(authorizationPill(snapshot(config(), 'paused')).tone).toBe('amber')
    expect(authorizationPill(snapshot(config(), 'disabled')).tone).toBe('neutral')
    expect(formatExpiry(null)).toBe('Not granted')
    expect(formatExpiry(1_800_000_000_000)).toMatch(/^\d{4}-\d{2}-\d{2}$/)
  })
})
