import { describe, expect, it, vi } from 'vitest'
import type { GlobalSettings } from '../../../shared/global-settings-types'
import type { PersistedState } from '../../../shared/persisted-state-types'
import { updateSettings, type SettingsMutationOperations } from './settings-update'

// Issue #244: a client built before `deliveryModels` still writes the retired
// CodeBuddy-only scalar. The update boundary folds it into the per-agent record
// (and a blank still means "cleared") instead of dropping the write.
type LegacyDeliveryUpdate = Partial<GlobalSettings> & { deliveryCodeBuddyModel?: string }

function makeOperations(deliveryModels?: Record<string, string>): SettingsMutationOperations {
  return {
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: only the fields updateSettings reads for this setting.
    state: { settings: { machineName: '', deliveryModels }, repos: [] } as unknown as PersistedState,
    bumpLocalWorktreeScanGeneration: vi.fn(),
    removeRetainedBlob: vi.fn(),
    scheduleSave: vi.fn(),
    notifySettingsChanged: vi.fn()
  }
}

describe('updateSettings deliveryModels', () => {
  it('folds a legacy-only write into deliveryModels.codebuddy', () => {
    const operations = makeOperations()

    const next = updateSettings(operations, {
      deliveryCodeBuddyModel: '  cb-model  '
    } as LegacyDeliveryUpdate)

    expect(next.deliveryModels).toEqual({ codebuddy: 'cb-model' })
  })

  it('clears codebuddy on a blank legacy write and leaves other agents alone', () => {
    const operations = makeOperations({ codebuddy: 'old', codex: 'gpt-5.3-codex' })

    const next = updateSettings(operations, {
      deliveryCodeBuddyModel: '   '
    } as LegacyDeliveryUpdate)

    expect(next.deliveryModels).toEqual({ codex: 'gpt-5.3-codex' })
  })

  it('lets an explicit record win over a legacy key in the same update', () => {
    const operations = makeOperations({ codex: 'gpt-5.3-codex' })

    const next = updateSettings(operations, {
      deliveryModels: { claude: 'claude-opus-4-6' },
      deliveryCodeBuddyModel: 'cb-model'
    } as LegacyDeliveryUpdate)

    expect(next.deliveryModels).toEqual({ claude: 'claude-opus-4-6' })
  })
})
