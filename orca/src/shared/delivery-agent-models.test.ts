import { describe, expect, it } from 'vitest'
import {
  mergeLegacyDeliveryAgentModels,
  normalizeDeliveryAgentModels,
  readLegacyDeliveryCodeBuddyModel
} from './delivery-agent-models'

// Issue #244: `deliveryModels` is a per-agent record; the retired
// `deliveryCodeBuddyModel` scalar folds into `codebuddy` on both the load and
// update paths, and an explicit per-agent value always wins.
describe('normalizeDeliveryAgentModels', () => {
  it('keeps only known agents with non-blank string models, trimmed', () => {
    expect(
      normalizeDeliveryAgentModels({
        codebuddy: '  custom-local:deepseek-v4.1-flash ',
        codex: 'gpt-5.3-codex',
        notAnAgent: 'x',
        claude: '   ',
        aider: 42
      })
    ).toEqual({
      codebuddy: 'custom-local:deepseek-v4.1-flash',
      codex: 'gpt-5.3-codex'
    })
  })

  it('returns an empty record for absent or non-object input', () => {
    expect(normalizeDeliveryAgentModels(undefined)).toEqual({})
    expect(normalizeDeliveryAgentModels('codebuddy')).toEqual({})
    expect(normalizeDeliveryAgentModels(null)).toEqual({})
  })
})

describe('readLegacyDeliveryCodeBuddyModel', () => {
  it('reads the retired scalar trimmed, blank as absent', () => {
    expect(readLegacyDeliveryCodeBuddyModel({ deliveryCodeBuddyModel: '  cb-model ' })).toBe(
      'cb-model'
    )
    expect(readLegacyDeliveryCodeBuddyModel({ deliveryCodeBuddyModel: '   ' })).toBeUndefined()
    expect(readLegacyDeliveryCodeBuddyModel({})).toBeUndefined()
    expect(readLegacyDeliveryCodeBuddyModel(undefined)).toBeUndefined()
  })
})

describe('mergeLegacyDeliveryAgentModels', () => {
  it('folds the legacy scalar into codebuddy only when the record lacks one', () => {
    expect(mergeLegacyDeliveryAgentModels(undefined, 'cb-model')).toEqual({
      codebuddy: 'cb-model'
    })
    expect(
      mergeLegacyDeliveryAgentModels({ codebuddy: 'explicit', codex: 'gpt-5' }, 'cb-model')
    ).toEqual({ codebuddy: 'explicit', codex: 'gpt-5' })
    expect(mergeLegacyDeliveryAgentModels({ codex: 'gpt-5' }, undefined)).toEqual({
      codex: 'gpt-5'
    })
  })
})
