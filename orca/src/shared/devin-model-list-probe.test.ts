import { describe, expect, it } from 'vitest'
import {
  parseDevinModelFamilies,
  parseDevinModelList,
  parseDevinModelVariantIndex
} from './devin-model-list-probe'

// `devin models list --format json` shape, trimmed to the fields the parser
// reads. Family slug is the stable --model handle; family_uid is a dated
// snapshot that must not leak into the picker when a slug exists.
const LISTING = JSON.stringify({
  families: [
    {
      family_label: 'SWE-2 Flash',
      family_uid: 'swe-2-flash',
      slug: 'swe-2-flash',
      aliases: [],
      variants: [{ model_uid: 'swe-2-flash-medium', label: 'SWE-2 Flash Medium' }]
    },
    {
      family_label: 'DeepSeek V4.1 Flash',
      family_uid: 'deepseek-v4-1-flash-1017',
      slug: 'deepseek-v4.1-flash',
      aliases: [],
      variants: []
    },
    { family_label: 'Broken', variants: 'not-an-array' },
    'not-an-object'
  ]
})

describe('parseDevinModelFamilies', () => {
  it('emits one row per family keyed by slug, never the rotating uid', () => {
    expect(parseDevinModelFamilies(LISTING)).toEqual([
      { id: 'swe-2-flash', label: 'SWE-2 Flash' },
      { id: 'deepseek-v4.1-flash', label: 'DeepSeek V4.1 Flash' }
    ])
  })

  it('falls back to family_uid when the slug is absent', () => {
    const text = JSON.stringify({
      families: [{ family_label: 'NoSlug', family_uid: 'no-slug-1' }]
    })

    expect(parseDevinModelFamilies(text)).toEqual([{ id: 'no-slug-1', label: 'NoSlug' }])
  })

  it('answers an empty list for malformed JSON or a missing families array', () => {
    expect(parseDevinModelFamilies('not json')).toEqual([])
    expect(parseDevinModelFamilies('{"families": {}}')).toEqual([])
    expect(parseDevinModelFamilies('[]')).toEqual([])
    expect(parseDevinModelFamilies('null')).toEqual([])
  })
})

describe('parseDevinModelList', () => {
  it('maps families to commit-message model rows', () => {
    expect(parseDevinModelList(LISTING)).toEqual([
      { id: 'swe-2-flash', label: 'SWE-2 Flash' },
      { id: 'deepseek-v4.1-flash', label: 'DeepSeek V4.1 Flash' }
    ])
  })
})

describe('parseDevinModelVariantIndex', () => {
  it('maps every variant model_uid to its family slug', () => {
    const text = JSON.stringify({
      families: [
        {
          slug: 'swe-2-flash',
          family_uid: 'swe-2-flash-2026-01',
          variants: [
            { model_uid: 'swe-2-flash-medium' },
            { model_uid: 'swe-2-flash-lightning' },
            { model_uid: 'swe-2-flash-medium' }
          ]
        },
        {
          slug: 'deepseek-v4.1-flash',
          variants: [{ model_uid: 'deepseek-v4-1-flash-1017-none' }]
        },
        { family_uid: 'no-slug-family', variants: [{ model_uid: 'no-slug-variant' }] },
        { slug: 'broken', variants: 'not-an-array' }
      ]
    })

    const index = parseDevinModelVariantIndex(text)
    expect(index.get('swe-2-flash-medium')).toBe('swe-2-flash')
    expect(index.get('swe-2-flash-lightning')).toBe('swe-2-flash')
    expect(index.get('deepseek-v4-1-flash-1017-none')).toBe('deepseek-v4.1-flash')
    expect(index.get('no-slug-variant')).toBe('no-slug-family')
    expect(index.size).toBe(4)
  })

  it('drops a model_uid claimed by two different families', () => {
    const text = JSON.stringify({
      families: [
        { slug: 'family-a', variants: [{ model_uid: 'shared-variant' }] },
        { slug: 'family-b', variants: [{ model_uid: 'shared-variant' }] },
        { slug: 'family-c', variants: [{ model_uid: 'shared-variant' }] }
      ]
    })

    const index = parseDevinModelVariantIndex(text)
    expect(index.has('shared-variant')).toBe(false)
  })

  it('answers an empty map for malformed JSON or a missing families array', () => {
    expect(parseDevinModelVariantIndex('not json').size).toBe(0)
    expect(parseDevinModelVariantIndex('{"families": {}}').size).toBe(0)
    expect(parseDevinModelVariantIndex('[]').size).toBe(0)
  })
})
