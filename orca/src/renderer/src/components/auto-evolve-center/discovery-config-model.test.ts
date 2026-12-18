import { describe, expect, it } from 'vitest'
import type { AutoEvolveLiveConfig, AutoEvolveLiveSnapshot } from '../../../../shared/auto-evolve-center-types'
import {
  authorizationPill,
  formatExpiry,
  grossThreshold,
  isReasoningSupported,
  modelOptionsFor,
  reasoningOptionsFor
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

  it('derives model and reasoning options from Orca agent catalogs', () => {
    expect(modelOptionsFor('codex').length).toBeGreaterThan(0)
    const efforts = reasoningOptionsFor('codex', null).map((option) => option.id)
    expect(efforts).toContain('high')
    expect(isReasoningSupported('codex', null, 'high')).toBe(true)
    expect(isReasoningSupported('codex', null, 'impossible')).toBe(false)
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
