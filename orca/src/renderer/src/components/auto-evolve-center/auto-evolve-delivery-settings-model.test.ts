import { describe, expect, it } from 'vitest'
import {
  AUTO_EVOLVE_DELIVERY_SCHEMA_VERSION,
  type AutoEvolveDeliveryPolicy
} from '../../../../shared/auto-evolve-delivery-contract'
import type {
  AutoEvolveDeliveryPolicyEntry,
  AutoEvolveDeliveryPolicyInput
} from '../../../../shared/auto-evolve-center-types'
import type { TaskWorkbenchDeliverModelField } from '@/lib/task-workbench/task-workbench-deliver-model-field'
import {
  autoEvolveDeliveryDraftForAgent,
  autoEvolveDeliveryDraftFromPolicy,
  autoEvolveDeliveryDraftToInput,
  autoEvolveDeliveryFixEntries,
  autoEvolveDeliveryModelValidity,
  autoEvolveDeliveryRepoId,
  type AutoEvolveDeliveryDraft
} from './auto-evolve-delivery-settings-model'

function policy(overrides: Partial<AutoEvolveDeliveryPolicy> = {}): AutoEvolveDeliveryPolicy {
  return {
    schemaVersion: AUTO_EVOLVE_DELIVERY_SCHEMA_VERSION,
    revision: 3,
    enabled: true,
    agent: 'codex',
    model: 'gpt-5.3-codex',
    target: { repo: 'repo-1', remote: 'origin', branch: 'main' },
    integration: 'pr',
    allow: autoEvolveDeliveryDraftFromPolicy(null).allow,
    maxConcurrent: 1,
    maxRetries: 2,
    source: 'state-dir',
    ...overrides
  }
}

function entry(overrides: Partial<AutoEvolveDeliveryPolicyEntry> = {}): AutoEvolveDeliveryPolicyEntry {
  return {
    repo: 'id:repo-1',
    configured: true,
    policy: policy(),
    ...overrides
  }
}

function draft(overrides: Partial<AutoEvolveDeliveryDraft> = {}): AutoEvolveDeliveryDraft {
  return { ...autoEvolveDeliveryDraftFromPolicy(policy()), ...overrides }
}

function modelField(
  state: TaskWorkbenchDeliverModelField['state'],
  options: { id: string; label: string }[] = []
): TaskWorkbenchDeliverModelField {
  return { agent: 'codex', state, options }
}

describe('autoEvolveDeliveryRepoId', () => {
  it('strips the worktree-facing id: prefix the Center selector carries', () => {
    expect(autoEvolveDeliveryRepoId('id:repo-1')).toBe('repo-1')
    expect(autoEvolveDeliveryRepoId('repo-1')).toBe('repo-1')
  })
})

describe('autoEvolveDeliveryDraftFromPolicy / ToInput', () => {
  it('round-trips a stored policy into the editable draft and back', () => {
    const stored = policy({ allow: { ...policy().allow, createPr: true, merge: true } })
    const input = autoEvolveDeliveryDraftToInput(
      autoEvolveDeliveryDraftFromPolicy(stored),
      'id:repo-1'
    )
    expect(input).toEqual({
      schemaVersion: AUTO_EVOLVE_DELIVERY_SCHEMA_VERSION,
      enabled: true,
      agent: 'codex',
      model: 'gpt-5.3-codex',
      target: { repo: 'repo-1', remote: 'origin', branch: 'main' },
      integration: 'pr',
      allow: { ...stored.allow },
      maxConcurrent: 1,
      maxRetries: 2
    } satisfies AutoEvolveDeliveryPolicyInput)
  })

  it('saves an incomplete target as null instead of inventing a default branch', () => {
    const input = autoEvolveDeliveryDraftToInput(draft({ branch: '  ' }), 'id:repo-1')
    expect(input.target).toBeNull()
  })

  it('never carries revision/source on the wire input', () => {
    const input = autoEvolveDeliveryDraftToInput(draft(), 'id:repo-1')
    expect('revision' in input).toBe(false)
    expect('source' in input).toBe(false)
  })

  it('drops the model when no agent is chosen', () => {
    const input = autoEvolveDeliveryDraftToInput(
      draft({ agent: null, model: 'gpt-5.3-codex' }),
      'id:repo-1'
    )
    expect(input.agent).toBeNull()
    expect(input.model).toBeNull()
  })
})

describe('autoEvolveDeliveryDraftForAgent', () => {
  it('clears the model on agent switch — model ids are agent-scoped', () => {
    const next = autoEvolveDeliveryDraftForAgent(draft(), 'claude')
    expect(next.agent).toBe('claude')
    expect(next.model).toBeNull()
  })

  it('keeps the draft untouched for the same agent', () => {
    const current = draft()
    expect(autoEvolveDeliveryDraftForAgent(current, 'codex')).toBe(current)
  })
})

describe('autoEvolveDeliveryModelValidity', () => {
  it('is not-applicable without a model or an agent', () => {
    expect(autoEvolveDeliveryModelValidity(draft({ model: null }), modelField('ready'))).toBe(
      'not-applicable'
    )
    expect(
      autoEvolveDeliveryModelValidity(draft({ agent: null, model: 'x' }), modelField('ready'))
    ).toBe('not-applicable')
    expect(autoEvolveDeliveryModelValidity(null, modelField('ready'))).toBe('not-applicable')
  })

  it('reports checking/error/unverified/valid/invalid from the host field', () => {
    const d = draft()
    expect(autoEvolveDeliveryModelValidity(d, undefined)).toBe('checking')
    expect(autoEvolveDeliveryModelValidity(d, modelField('loading'))).toBe('checking')
    expect(autoEvolveDeliveryModelValidity(d, modelField('error'))).toBe('unverified')
    expect(autoEvolveDeliveryModelValidity(d, modelField('ready', [{ id: 'gpt-5.3-codex', label: 'x' }]))).toBe('valid')
    expect(autoEvolveDeliveryModelValidity(d, modelField('ready', [{ id: 'other', label: 'x' }]))).toBe('invalid')
    // An agent whose catalog cannot apply a launch-time model has field null:
    // a persisted model would be silently dropped, so it is a fix entry.
    expect(autoEvolveDeliveryModelValidity(d, null)).toBe('invalid')
  })
})

describe('autoEvolveDeliveryFixEntries', () => {
  it('flags a malformed stored document', () => {
    const fixes = autoEvolveDeliveryFixEntries(
      entry({ policy: null, configured: false, error: 'delivery_policy_invalid' }),
      null,
      'not-applicable'
    )
    expect(fixes.map((fix) => fix.id)).toContain('policy-error')
  })

  it('flags enabled-without-target only while enabled', () => {
    const noTarget = policy({ target: null })
    expect(
      autoEvolveDeliveryFixEntries(entry({ policy: noTarget }), null, 'not-applicable').map(
        (fix) => fix.id
      )
    ).toContain('target-missing')
    const disabled = policy({ target: null, enabled: false })
    expect(
      autoEvolveDeliveryFixEntries(entry({ policy: disabled }), null, 'not-applicable').map(
        (fix) => fix.id
      )
    ).not.toContain('target-missing')
  })

  it('flags a pinned model without an agent and model problems from validity', () => {
    const orphan = policy({ agent: null, model: 'gpt-5.3-codex' })
    const fixes = autoEvolveDeliveryFixEntries(entry({ policy: orphan }), null, 'invalid')
    expect(fixes.map((fix) => fix.id)).toEqual(
      expect.arrayContaining(['agent-missing', 'model-invalid'])
    )
  })
})
