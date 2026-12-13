import { describe, expect, it } from 'vitest'
import type { QuotaRoutingCandidateEntry } from './agent-quota-routing-types'
import {
  buildQuotaRoutingModelOptions,
  quotaRoutingCandidateLaunchModel
} from './quota-routing-launch-model'

function candidate(
  overrides: Partial<QuotaRoutingCandidateEntry> & { candidateId: string }
): QuotaRoutingCandidateEntry {
  return {
    agent: 'codex',
    profile: 'default',
    enabled: true,
    ...overrides
  }
}

describe('quotaRoutingCandidateLaunchModel', () => {
  it('prefers modelId and never treats a codex profile alias as a model', () => {
    expect(
      quotaRoutingCandidateLaunchModel('codex', { profile: 'fast', modelId: 'gpt-5.2' })
    ).toBe('gpt-5.2')
    expect(quotaRoutingCandidateLaunchModel('codex', { profile: 'fast' })).toBe('default')
    expect(quotaRoutingCandidateLaunchModel('devin', { profile: 'swe-2-flash' })).toBe(
      'swe-2-flash'
    )
  })
})

describe('buildQuotaRoutingModelOptions', () => {
  it('maps codex candidates only through explicit modelId', () => {
    const result = buildQuotaRoutingModelOptions({
      agent: 'codex',
      candidates: [
        candidate({ candidateId: 'codex:default', modelId: 'gpt-5.2-codex', profile: 'default' }),
        candidate({ candidateId: 'codex:fast', profile: 'fast' })
      ]
    })

    expect(result.options).toEqual([{ id: 'gpt-5.2-codex', label: 'default' }])
    expect(result.enabledCount).toBe(2)
    expect(result.unmapped).toEqual([
      { candidateId: 'codex:fast', reason: 'missing-model-id' }
    ])
  })

  it('uses the devin profile slug when modelId is absent', () => {
    const result = buildQuotaRoutingModelOptions({
      agent: 'devin',
      candidates: [
        candidate({ candidateId: 'devin:a', agent: 'devin', profile: 'swe-2-flash' }),
        candidate({
          candidateId: 'devin:b',
          agent: 'devin',
          profile: 'alias',
          modelId: 'swe-2-flash-medium'
        })
      ]
    })

    expect(result.options).toEqual([
      { id: 'swe-2-flash', label: 'swe-2-flash' },
      { id: 'swe-2-flash-medium', label: 'alias' }
    ])
    expect(result.unmappedCount).toBe(0)
  })

  it('prefixes only confirmed local codebuddy models, once', () => {
    const result = buildQuotaRoutingModelOptions({
      agent: 'codebuddy',
      codebuddyLocalModelIds: new Set(['deepseek-v4.1-flash']),
      candidates: [
        candidate({
          candidateId: 'cb:custom',
          agent: 'codebuddy',
          profile: 'deepseek-v4.1-flash'
        }),
        candidate({
          candidateId: 'cb:native',
          agent: 'codebuddy',
          profile: 'glm-5.2'
        }),
        candidate({
          candidateId: 'cb:prefixed',
          agent: 'codebuddy',
          profile: 'custom-local:already-local'
        })
      ]
    })

    expect(result.options).toEqual([
      { id: 'custom-local:deepseek-v4.1-flash', label: 'deepseek-v4.1-flash' },
      { id: 'glm-5.2', label: 'glm-5.2' },
      { id: 'custom-local:already-local', label: 'custom-local:already-local' }
    ])
    expect(result.options.some((o) => o.id.includes('custom-local:custom-local:'))).toBe(false)
  })

  it('keeps pi provider/model selectors distinct by full value', () => {
    const result = buildQuotaRoutingModelOptions({
      agent: 'pi',
      candidates: [
        candidate({
          candidateId: 'pi:a',
          agent: 'pi',
          profile: 'proxy-a/deepseek-chat'
        }),
        candidate({
          candidateId: 'pi:b',
          agent: 'pi',
          profile: 'proxy-b/deepseek-chat'
        })
      ]
    })

    expect(result.options.map((o) => o.id)).toEqual([
      'proxy-a/deepseek-chat',
      'proxy-b/deepseek-chat'
    ])
  })

  it('never guesses an antigravity display name into a model id', () => {
    const result = buildQuotaRoutingModelOptions({
      agent: 'antigravity',
      candidates: [
        candidate({
          candidateId: 'agy:display',
          agent: 'antigravity',
          profile: 'Gemini 3.1 Pro (High)'
        }),
        candidate({
          candidateId: 'agy:slug',
          agent: 'antigravity',
          profile: 'gemini-3.1-pro-high'
        }),
        candidate({
          candidateId: 'agy:model',
          agent: 'antigravity',
          profile: 'Some Alias',
          modelId: 'gemini-3.1-pro'
        })
      ]
    })

    expect(result.options).toEqual([
      { id: 'gemini-3.1-pro-high', label: 'gemini-3.1-pro-high' },
      { id: 'gemini-3.1-pro', label: 'Some Alias' }
    ])
    expect(result.unmapped).toEqual([
      { candidateId: 'agy:display', reason: 'not-launchable' }
    ])
  })

  it('dedupes by final launch id across profiles and pools, first wins', () => {
    const result = buildQuotaRoutingModelOptions({
      agent: 'devin',
      candidates: [
        candidate({ candidateId: 'devin:a', agent: 'devin', profile: 'swe-2-flash' }),
        candidate({
          candidateId: 'devin:b',
          agent: 'devin',
          profile: 'other-alias',
          modelId: 'swe-2-flash'
        }),
        candidate({ candidateId: 'devin:c', agent: 'devin', profile: 'swe-2-flash' })
      ]
    })

    expect(result.options).toEqual([{ id: 'swe-2-flash', label: 'swe-2-flash' }])
    expect(result.enabledCount).toBe(3)
  })

  it('filters disabled candidates and other agents entirely', () => {
    const result = buildQuotaRoutingModelOptions({
      agent: 'devin',
      candidates: [
        candidate({ candidateId: 'devin:off', agent: 'devin', enabled: false, profile: 'x' }),
        candidate({ candidateId: 'codex:other', agent: 'codex', modelId: 'gpt-5' }),
        candidate({ candidateId: 'devin:on', agent: 'devin', profile: 'swe-2' })
      ]
    })

    expect(result.enabledCount).toBe(1)
    expect(result.options).toEqual([{ id: 'swe-2', label: 'swe-2' }])
  })

  it('treats literal default as the agent-default row, never an option', () => {
    const result = buildQuotaRoutingModelOptions({
      agent: 'devin',
      candidates: [
        candidate({ candidateId: 'devin:d1', agent: 'devin', profile: ' Default ' }),
        candidate({ candidateId: 'devin:d2', agent: 'devin', modelId: 'DEFAULT', profile: 'x' }),
        candidate({ candidateId: 'devin:ok', agent: 'devin', profile: 'swe-2' })
      ]
    })

    expect(result.options).toEqual([{ id: 'swe-2', label: 'swe-2' }])
    expect(result.unmapped).toEqual([
      { candidateId: 'devin:d1', reason: 'agent-default' },
      { candidateId: 'devin:d2', reason: 'agent-default' }
    ])
  })

  it('distinguishes no-candidates, all-disabled and all-unmapped', () => {
    const none = buildQuotaRoutingModelOptions({ agent: 'devin', candidates: [] })
    expect(none).toMatchObject({ options: [], enabledCount: 0, unmappedCount: 0 })

    const disabled = buildQuotaRoutingModelOptions({
      agent: 'devin',
      candidates: [candidate({ candidateId: 'd', agent: 'devin', enabled: false })]
    })
    expect(disabled).toMatchObject({ options: [], enabledCount: 0, unmappedCount: 0 })

    const unmapped = buildQuotaRoutingModelOptions({
      agent: 'codex',
      candidates: [candidate({ candidateId: 'c', profile: 'alias-only' })]
    })
    expect(unmapped.options).toEqual([])
    expect(unmapped.enabledCount).toBe(1)
    expect(unmapped.unmappedCount).toBe(1)
  })
})
