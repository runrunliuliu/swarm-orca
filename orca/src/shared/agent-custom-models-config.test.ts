import { describe, expect, it } from 'vitest'
import {
  agentCustomModelLaunchId,
  parseModelListConfig,
  parsePiModelsConfig
} from './agent-custom-models-config'

// Issue #250: models.json also carries apiKey/url/compat knobs. The parse is
// the boundary that keeps them out of the UI, RPC results and logs — the
// invariant worth pinning is that only id + name survive.
describe('parseModelListConfig', () => {
  it('keeps only id and name from each entry', () => {
    const text = JSON.stringify({
      models: [
        {
          id: 'deepseek-v4.1-flash',
          name: 'DeepSeek V4.1 Flash',
          vendor: 'deepseek',
          url: 'https://example.com/v1',
          apiKey: 'sk-secret',
          api: { type: 'openai', key: 'sk-secret-2' }
        }
      ]
    })

    const models = parseModelListConfig(text)

    expect(models).toEqual([{ id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' }])
    expect(JSON.stringify(models)).not.toContain('sk-secret')
    expect(JSON.stringify(models)).not.toContain('example.com')
  })

  it('falls back to the id when name is missing or blank', () => {
    const text = JSON.stringify({
      models: [{ id: 'local-a' }, { id: 'local-b', name: '   ' }]
    })

    expect(parseModelListConfig(text)).toEqual([
      { id: 'local-a', name: 'local-a' },
      { id: 'local-b', name: 'local-b' }
    ])
  })

  it('drops malformed rows and dedupes ids', () => {
    const text = JSON.stringify({
      models: [
        null,
        'not-an-object',
        { name: 'no id' },
        { id: '  ' },
        { id: 'a' },
        { id: 'a', name: 'dup' },
        { id: 'b' }
      ]
    })

    expect(parseModelListConfig(text)).toEqual([
      { id: 'a', name: 'a' },
      { id: 'b', name: 'b' }
    ])
  })

  it('answers an empty list for malformed JSON or a missing models array', () => {
    expect(parseModelListConfig('not json')).toEqual([])
    expect(parseModelListConfig('{"models": {}}')).toEqual([])
    expect(parseModelListConfig('[]')).toEqual([])
    expect(parseModelListConfig('null')).toEqual([])
  })
})

describe('parsePiModelsConfig', () => {
  it('emits provider/model selectors and keeps only id + name', () => {
    const text = JSON.stringify({
      $schema: 'https://pi.dev/schemas/models.json',
      providers: {
        rapidproxy: {
          name: 'RapidProxy',
          baseUrl: 'https://example.com/v1',
          api: 'openai-completions',
          apiKey: 'sk-secret',
          models: [
            {
              id: 'deepseek-v4.1-flash',
              name: 'ds_v4_flash_rp',
              reasoning: true,
              contextWindow: 1000000
            }
          ]
        }
      }
    })

    const models = parsePiModelsConfig(text)

    expect(models).toEqual([
      { id: 'rapidproxy/deepseek-v4.1-flash', name: 'ds_v4_flash_rp' }
    ])
    expect(JSON.stringify(models)).not.toContain('sk-secret')
    expect(JSON.stringify(models)).not.toContain('example.com')
  })

  it('keeps the same model id under different providers distinct', () => {
    const text = JSON.stringify({
      providers: {
        alpha: { models: [{ id: 'shared-id' }] },
        beta: { models: [{ id: 'shared-id', name: 'Beta Shared' }] }
      }
    })

    expect(parsePiModelsConfig(text)).toEqual([
      { id: 'alpha/shared-id', name: 'alpha/shared-id' },
      { id: 'beta/shared-id', name: 'Beta Shared' }
    ])
  })

  it('drops malformed providers and rows', () => {
    const text = JSON.stringify({
      providers: {
        broken: 'not-an-object',
        empty: { models: 'nope' },
        ok: {
          models: [null, { name: 'no id' }, { id: '  ' }, { id: 'm1' }, { id: 'm1' }]
        }
      }
    })

    expect(parsePiModelsConfig(text)).toEqual([{ id: 'ok/m1', name: 'ok/m1' }])
  })

  it('answers an empty list for malformed JSON or a missing providers map', () => {
    expect(parsePiModelsConfig('not json')).toEqual([])
    expect(parsePiModelsConfig('{"providers": []}')).toEqual([])
    expect(parsePiModelsConfig('{"models": []}')).toEqual([])
    expect(parsePiModelsConfig('null')).toEqual([])
  })
})

describe('agentCustomModelLaunchId', () => {
  it('prefixes the CodeBuddy config id for the CLI', () => {
    expect(agentCustomModelLaunchId('codebuddy', 'deepseek-v4.1-flash')).toBe(
      'custom-local:deepseek-v4.1-flash'
    )
  })

  it('passes a Pi provider/model selector through unchanged', () => {
    expect(agentCustomModelLaunchId('pi', 'rapidproxy/deepseek-v4.1-flash')).toBe(
      'rapidproxy/deepseek-v4.1-flash'
    )
  })

  it('passes a Devin catalog slug or variant UID through unchanged', () => {
    expect(agentCustomModelLaunchId('devin', 'swe-2-flash-medium')).toBe('swe-2-flash-medium')
  })
})
