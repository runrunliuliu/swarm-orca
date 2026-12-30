import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  AutoEvolveDeliveryPolicyError,
  evaluateAutoEvolveDeliveryRequest,
  normalizeAutoEvolveDeliveryPolicy
} from './auto-evolve-delivery-contract'

/**
 * `swarm/examples/delivery-request-contract-v1.json` is the one document both
 * this validator and `swarm/tests/core/test_auto_evolve_delivery_policy.py`
 * evaluate. A divergence here is a wire break, not a fixture problem.
 */
const CONTRACT = resolve(process.cwd(), '../swarm/examples/delivery-request-contract-v1.json')

type ContractCase = {
  name: string
  expect: 'accept' | 'refuse'
  code?: string
  policy: unknown
  request: unknown
  result?: unknown
}

const cases = (JSON.parse(readFileSync(CONTRACT, 'utf8')) as { cases: ContractCase[] }).cases

const VALID_REQUEST = {
  schemaVersion: 1,
  taskKey: 'example/project#12',
  attemptId: 'attempt-1',
  reviewedHead: 'a'.repeat(40),
  repo: 'example/project',
  worktree: 'id:example/project::/srv/worktrees/issue-12',
  target: { remote: 'origin', branch: 'main' },
  requested: ['createPr'],
  agent: 'codex'
}

const ENABLED_POLICY = {
  schemaVersion: 1,
  enabled: true,
  target: { repo: 'example/project', remote: 'origin', branch: 'main' },
  allow: { createPr: true }
}

function refusal(run: () => unknown): string {
  try {
    run()
  } catch (error) {
    if (error instanceof AutoEvolveDeliveryPolicyError) {
      return error.code
    }
    throw error
  }
  throw new Error('expected a refusal')
}

describe('shared delivery contract fixture (swarm reads the same file)', () => {
  it('covers accept and every refusal family, with unique names', () => {
    const names = cases.map((entry) => entry.name)
    expect(new Set(names).size).toBe(names.length)
    expect(cases.length).toBeGreaterThanOrEqual(15)
    expect(cases.some((entry) => entry.expect === 'accept')).toBe(true)
    expect(new Set(cases.filter((entry) => entry.expect === 'refuse').map((entry) => entry.code)))
      .toEqual(
        new Set([
          'delivery_disabled',
          'delivery_policy_unknown_version',
          'delivery_target_missing',
          'delivery_unknown_version',
          'delivery_request_invalid',
          'delivery_repo_mismatch',
          'delivery_worktree_invalid',
          'delivery_worktree_mismatch',
          'delivery_target_mismatch',
          'delivery_agent_mismatch',
          'delivery_model_agent_mismatch',
          'delivery_model_mismatch',
          'delivery_not_authorized'
        ])
      )
  })

  it.each(cases)('$name matches its pinned outcome', (entry) => {
    const decision = evaluateAutoEvolveDeliveryRequest(entry.policy, entry.request)
    if (entry.expect === 'accept') {
      expect(decision).toEqual(entry.result)
    } else {
      expect(decision).toEqual({ status: 'refused', code: entry.code })
    }
  })
})

describe('delivery policy normalization', () => {
  it('keeps the manual default when no policy exists', () => {
    const policy = normalizeAutoEvolveDeliveryPolicy(null)
    expect(policy.enabled).toBe(false)
    expect(policy.source).toBe('default')
    expect(Object.values(policy.allow).every((flag) => flag === false)).toBe(true)
    expect(evaluateAutoEvolveDeliveryRequest(null, VALID_REQUEST)).toEqual({
      status: 'refused',
      code: 'delivery_disabled'
    })
  })

  it('names an unknown schema version instead of silently defaulting', () => {
    expect(refusal(() => normalizeAutoEvolveDeliveryPolicy({ schemaVersion: 2 }))).toBe(
      'delivery_policy_unknown_version'
    )
  })

  it('refuses a model that has no agent namespace', () => {
    expect(
      refusal(() => normalizeAutoEvolveDeliveryPolicy({ schemaVersion: 1, model: 'gpt-5.3-codex' }))
    ).toBe('delivery_policy_invalid')
  })

  it('refuses unknown or non-boolean allow flags', () => {
    for (const allow of [{ mergeNow: true }, { merge: 'yes' }]) {
      expect(refusal(() => normalizeAutoEvolveDeliveryPolicy({ schemaVersion: 1, allow }))).toBe(
        'delivery_policy_invalid'
      )
    }
  })

  it('requires a complete target and positive concurrency', () => {
    for (const value of [
      { schemaVersion: 1, target: { repo: 'example/project' } },
      { schemaVersion: 1, maxConcurrent: 0 },
      { schemaVersion: 1, maxRetries: -1 },
      { schemaVersion: 1, integration: 'direct-push' }
    ]) {
      expect(refusal(() => normalizeAutoEvolveDeliveryPolicy(value))).toBe(
        'delivery_policy_invalid'
      )
    }
  })

  // Mirrors MergeTrainPolicyTests in swarm/tests/core/test_auto_evolve_delivery_policy.py.
  const MERGE_POLICY = {
    schemaVersion: 1,
    enabled: true,
    target: { repo: 'example/project', remote: 'origin', branch: 'main' },
    integration: 'pr',
    allow: { merge: true, createPr: true },
    mergeTrain: {
      plan: '/etc/peer-plan.json',
      stateDir: '/var/lib/merge-train',
      bearerFile: '/run/secrets/forgejo.token',
      scopePolicy: '/etc/scope.json'
    }
  }

  it('defaults mergeTrain to null and round-trips a valid block', () => {
    expect(normalizeAutoEvolveDeliveryPolicy(ENABLED_POLICY).mergeTrain).toBeNull()
    expect(normalizeAutoEvolveDeliveryPolicy(null).mergeTrain).toBeNull()
    const policy = normalizeAutoEvolveDeliveryPolicy(MERGE_POLICY)
    expect(policy.mergeTrain).toEqual(MERGE_POLICY.mergeTrain)
    expect(
      normalizeAutoEvolveDeliveryPolicy({
        ...MERGE_POLICY,
        mergeTrain: { plan: '/p.json', stateDir: '/s' }
      }).mergeTrain
    ).toEqual({ plan: '/p.json', stateDir: '/s' })
  })

  it('refuses a mergeTrain block without pr integration and both grants', () => {
    for (const mutate of [
      (p: Record<string, unknown>) => ({ ...p, integration: 'local-merge' }),
      (p: Record<string, unknown>) => ({
        ...p,
        allow: { ...(p.allow as object), merge: false }
      }),
      (p: Record<string, unknown>) => ({
        ...p,
        allow: { ...(p.allow as object), createPr: false }
      }),
      (p: Record<string, unknown>) => ({ ...p, allow: {} })
    ]) {
      expect(
        refusal(() =>
          normalizeAutoEvolveDeliveryPolicy(mutate({ ...MERGE_POLICY }))
        )
      ).toBe('delivery_policy_invalid')
    }
  })

  it('refuses a malformed mergeTrain block', () => {
    for (const block of [
      '/etc/peer-plan.json',
      {},
      { plan: '/p.json' },
      { plan: '', stateDir: '/s' }
    ]) {
      expect(
        refusal(() =>
          normalizeAutoEvolveDeliveryPolicy({ ...MERGE_POLICY, mergeTrain: block })
        )
      ).toBe('delivery_policy_invalid')
    }
  })
})

describe('delivery request evaluation', () => {
  it('records version, revision, source and authorized scope in the ready envelope', () => {
    const decision = evaluateAutoEvolveDeliveryRequest(
      { ...ENABLED_POLICY, revision: 4, allow: { commit: true, createPr: true } },
      VALID_REQUEST
    )
    expect(decision).toEqual({
      status: 'ready',
      actions: ['createPr'],
      policy: {
        version: 1,
        revision: 4,
        source: 'deliveryPolicy',
        integration: 'pr',
        allow: {
          commit: true,
          pushSource: false,
          createPr: true,
          merge: false,
          closeIssue: false,
          archiveAfter: false
        }
      }
    })
  })

  it('never lets receipt claims authorize a merge', () => {
    expect(
      evaluateAutoEvolveDeliveryRequest(ENABLED_POLICY, {
        ...VALID_REQUEST,
        requested: ['createPr', 'merge'],
        allowMerge: true,
        receipt: { allowMerge: true }
      })
    ).toEqual({ status: 'refused', code: 'delivery_not_authorized' })
  })

  it('ignores unknown request members instead of trusting them', () => {
    expect(
      evaluateAutoEvolveDeliveryRequest(ENABLED_POLICY, {
        ...VALID_REQUEST,
        extra: { merge: true },
        allow: { merge: true }
      }).status
    ).toBe('ready')
  })

  it('requires a git object name for the reviewed head', () => {
    for (const reviewedHead of ['a'.repeat(39), 'z'.repeat(40), '']) {
      expect(
        evaluateAutoEvolveDeliveryRequest(ENABLED_POLICY, { ...VALID_REQUEST, reviewedHead })
      ).toEqual({ status: 'refused', code: 'delivery_request_invalid' })
    }
  })

  it('requires a full selector with an absolute path', () => {
    for (const worktree of [
      'id:example/project::relative/path',
      'id:example/project',
      'example/project::/srv/worktrees/issue-12'
    ]) {
      expect(
        evaluateAutoEvolveDeliveryRequest(ENABLED_POLICY, { ...VALID_REQUEST, worktree })
      ).toEqual({ status: 'refused', code: 'delivery_worktree_invalid' })
    }
  })
})
