import { describe, expect, it } from 'vitest'
import { parseDevinModelFamilies, parseDevinModelList } from './devin-model-list-probe'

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
