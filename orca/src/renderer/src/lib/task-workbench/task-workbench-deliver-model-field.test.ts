import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  describeTaskWorkbenchDeliverAgentField,
  describeTaskWorkbenchDeliverAgents,
  describeTaskWorkbenchDeliverModel,
  enrichTaskWorkbenchDeliverAgentField,
  resolveTaskWorkbenchDeliverAgent
} from './task-workbench-deliver-model-field'

// Issue #244: the confirmation's model row is catalog-gated. Issue #250 adds
// the agent picker and the executing host's configured models. This module is
// the only place that decides both, so the gates are tested here rather than
// through hand-built props in the confirm suite.
const mocks = vi.hoisted(() => {
  const store: {
    settings: {
      defaultTuiAgent?: string | null
      disabledTuiAgents?: string[]
      deliveryModels?: Record<string, string>
      activeRuntimeEnvironmentId?: string | null
    }
    detectedAgentIds: string[]
    remoteDetectedAgentIds: Record<string, string[]>
    getKnownWorktreeById?: (id: string) => { path: string } | undefined
  } = { settings: {}, detectedAgentIds: [], remoteDetectedAgentIds: {} }
  return {
    store,
    getConnectionId: vi.fn(),
    readRuntimeAgentCustomModels: vi.fn(),
    discoverRuntimeCommitMessageModels: vi.fn()
  }
})

vi.mock('@/store', () => ({ useAppStore: { getState: () => mocks.store } }))

vi.mock('@/lib/connection-context', () => ({ getConnectionId: mocks.getConnectionId }))

vi.mock('@/runtime/runtime-git-client', () => ({
  readRuntimeAgentCustomModels: mocks.readRuntimeAgentCustomModels,
  discoverRuntimeCommitMessageModels: mocks.discoverRuntimeCommitMessageModels
}))

const WORKTREE_ID = 'repo-1::/work/tree'

beforeEach(() => {
  vi.clearAllMocks()
  mocks.store.settings = {}
  mocks.store.detectedAgentIds = []
  mocks.store.remoteDetectedAgentIds = {}
  mocks.store.getKnownWorktreeById = undefined
  mocks.getConnectionId.mockReturnValue(null)
  mocks.readRuntimeAgentCustomModels.mockResolvedValue({ ok: true, models: [] })
  mocks.discoverRuntimeCommitMessageModels.mockResolvedValue({ success: false, error: 'no probe' })
})

describe('resolveTaskWorkbenchDeliverAgent', () => {
  it('reads the local host detections for a local workspace', () => {
    mocks.store.detectedAgentIds = ['codex']

    expect(resolveTaskWorkbenchDeliverAgent(WORKTREE_ID)).toBe('codex')
  })

  it('reads the remote host detections for a remote workspace', () => {
    mocks.getConnectionId.mockReturnValue('conn-1')
    mocks.store.detectedAgentIds = ['claude']
    mocks.store.remoteDetectedAgentIds = { 'conn-1': ['codebuddy'] }

    expect(resolveTaskWorkbenchDeliverAgent(WORKTREE_ID)).toBe('codebuddy')
  })

  it('returns null when no detected agent can be picked', () => {
    expect(resolveTaskWorkbenchDeliverAgent(WORKTREE_ID)).toBeNull()
  })
})

describe('describeTaskWorkbenchDeliverAgents', () => {
  it('lists detected-and-enabled agents in auto-pick order with the resolution as default', () => {
    mocks.store.detectedAgentIds = ['aider', 'codebuddy', 'codex']
    mocks.store.settings.defaultTuiAgent = 'codebuddy'

    const { agents, resolvedAgent } = describeTaskWorkbenchDeliverAgents(WORKTREE_ID)

    // Auto-pick order puts codex before aider before codebuddy; the configured
    // default wins the resolution but not the list order.
    expect(agents).toEqual(['codex', 'aider', 'codebuddy'])
    expect(resolvedAgent).toBe('codebuddy')
  })

  it('drops disabled agents from the candidates', () => {
    mocks.store.detectedAgentIds = ['codex', 'codebuddy']
    mocks.store.settings.disabledTuiAgents = ['codex']

    expect(describeTaskWorkbenchDeliverAgents(WORKTREE_ID).agents).toEqual(['codebuddy'])
  })

  it('auto-picks when the default is blank, matching the launcher', () => {
    mocks.store.detectedAgentIds = ['codex']
    mocks.store.settings.defaultTuiAgent = 'blank'

    const { agents, resolvedAgent } = describeTaskWorkbenchDeliverAgents(WORKTREE_ID)

    expect(agents).toEqual(['codex'])
    expect(resolvedAgent).toBe('codex')
  })
})

describe('describeTaskWorkbenchDeliverModel', () => {
  it('offers no field for an agent whose catalog has no launch-time model flag', () => {
    // Aider has no session-option catalog, so `launchAgentInNewTab` cannot
    // apply a model.
    expect(describeTaskWorkbenchDeliverModel('aider')).toBeNull()
  })

  it('offers the catalog ids and prefills the persisted default', () => {
    mocks.store.settings.deliveryModels = { codex: 'gpt-5.6-sol' }

    const field = describeTaskWorkbenchDeliverModel('codex')

    expect(field?.agent).toBe('codex')
    expect(field?.options.some((option) => option.id === 'gpt-5.6-sol')).toBe(true)
    expect(field?.defaultModel).toBe('gpt-5.6-sol')
    // The default is already a catalog id, so it must not be added twice.
    expect(field?.options.filter((option) => option.id === 'gpt-5.6-sol')).toHaveLength(1)
  })

  it('keeps a persisted id the catalog does not list, so the default stays selectable', () => {
    mocks.store.settings.deliveryModels = { codex: '  local:custom  ' }

    const field = describeTaskWorkbenchDeliverModel('codex')

    expect(field?.options).toContainEqual({ id: 'local:custom', label: 'local:custom' })
    expect(field?.defaultModel).toBe('local:custom')
  })

  it('offers the seeded Devin families through the same catalog gate', () => {
    const field = describeTaskWorkbenchDeliverModel('devin')

    expect(field?.options.map((option) => option.id)).toEqual([
      'swe-2-flash',
      'gemini-4-neon',
      'deepseek-v4.1-flash'
    ])
  })
})

describe('describeTaskWorkbenchDeliverAgentField', () => {
  it('returns null when the host detected no agent', () => {
    expect(describeTaskWorkbenchDeliverAgentField(WORKTREE_ID)).toBeNull()
  })

  it('carries every candidate with its own model field', () => {
    mocks.store.detectedAgentIds = ['aider', 'codebuddy']

    const field = describeTaskWorkbenchDeliverAgentField(WORKTREE_ID)

    // Auto-pick order puts aider before codebuddy, so aider is the resolution.
    expect(field?.agents).toEqual(['aider', 'codebuddy'])
    expect(field?.resolvedAgent).toBe('aider')
    expect(field?.modelFields.codebuddy?.agent).toBe('codebuddy')
    expect(field?.modelFields.aider).toBeUndefined()
  })
})

describe('enrichTaskWorkbenchDeliverAgentField', () => {
  it('appends the host-configured models as custom-local ids with config names', async () => {
    mocks.store.detectedAgentIds = ['codebuddy']
    mocks.store.getKnownWorktreeById = () => ({ path: '/work/tree' })
    mocks.readRuntimeAgentCustomModels.mockResolvedValue({
      ok: true,
      models: [{ id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' }]
    })

    const base = describeTaskWorkbenchDeliverAgentField(WORKTREE_ID)
    const enriched = await enrichTaskWorkbenchDeliverAgentField(WORKTREE_ID, base!)

    expect(mocks.readRuntimeAgentCustomModels).toHaveBeenCalledWith(
      expect.objectContaining({ worktreeId: WORKTREE_ID, worktreePath: '/work/tree' }),
      'codebuddy'
    )
    expect(enriched.modelFields.codebuddy?.options).toContainEqual({
      id: 'custom-local:deepseek-v4.1-flash',
      label: 'DeepSeek V4.1 Flash'
    })
  })

  it('passes a Pi provider/model selector through without a prefix', async () => {
    mocks.store.detectedAgentIds = ['pi']
    mocks.readRuntimeAgentCustomModels.mockResolvedValue({
      ok: true,
      models: [{ id: 'rapidproxy/deepseek-v4.1-flash', name: 'ds_v4_flash_rp' }]
    })

    const base = describeTaskWorkbenchDeliverAgentField(WORKTREE_ID)
    const enriched = await enrichTaskWorkbenchDeliverAgentField(WORKTREE_ID, base!)

    expect(mocks.readRuntimeAgentCustomModels).toHaveBeenCalledWith(
      expect.anything(),
      'pi'
    )
    expect(enriched.modelFields.pi?.options).toContainEqual({
      id: 'rapidproxy/deepseek-v4.1-flash',
      label: 'ds_v4_flash_rp'
    })
  })

  it('merges the executing host’s live catalog listing for listModels agents', async () => {
    mocks.store.detectedAgentIds = ['devin']
    mocks.discoverRuntimeCommitMessageModels.mockResolvedValue({
      success: true,
      models: [
        { id: 'swe-2-flash', label: 'SWE-2 Flash' },
        { id: 'claude-opus-4.5', label: 'Claude Opus 4.5' }
      ]
    })

    const base = describeTaskWorkbenchDeliverAgentField(WORKTREE_ID)
    const enriched = await enrichTaskWorkbenchDeliverAgentField(WORKTREE_ID, base!)

    expect(mocks.discoverRuntimeCommitMessageModels).toHaveBeenCalledWith(
      expect.objectContaining({ worktreeId: WORKTREE_ID }),
      'devin'
    )
    const options = enriched.modelFields.devin?.options.map((option) => option.id)
    // The seed families stay; the host listing appends what the seed lacks.
    expect(options).toEqual([
      'swe-2-flash',
      'gemini-4-neon',
      'deepseek-v4.1-flash',
      'claude-opus-4.5'
    ])
  })

  it('replaces the Devin candidates with the pin file and skips the probe', async () => {
    mocks.store.detectedAgentIds = ['devin']
    mocks.readRuntimeAgentCustomModels.mockResolvedValue({
      ok: true,
      models: [
        { id: 'swe-2-flash-medium', name: 'SWE-2 Flash Medium' },
        { id: 'deepseek-v4.1-flash-high', name: 'DeepSeek V4.1 Flash High' }
      ]
    })
    mocks.discoverRuntimeCommitMessageModels.mockResolvedValue({
      success: true,
      models: [{ id: 'claude-opus-4.5', label: 'Claude Opus 4.5' }]
    })

    const base = describeTaskWorkbenchDeliverAgentField(WORKTREE_ID)
    const enriched = await enrichTaskWorkbenchDeliverAgentField(WORKTREE_ID, base!)

    // The pin file is the whole list: no seed families, no probed ids, and
    // the `models list` spawn never runs.
    expect(enriched.modelFields.devin?.options).toEqual([
      { id: 'swe-2-flash-medium', label: 'SWE-2 Flash Medium' },
      { id: 'deepseek-v4.1-flash-high', label: 'DeepSeek V4.1 Flash High' }
    ])
    expect(mocks.discoverRuntimeCommitMessageModels).not.toHaveBeenCalled()
  })

  it('keeps a persisted Devin default selectable when the pin file omits it', async () => {
    mocks.store.detectedAgentIds = ['devin']
    mocks.store.settings.deliveryModels = { devin: 'swe-2-flash-low' }
    mocks.readRuntimeAgentCustomModels.mockResolvedValue({
      ok: true,
      models: [{ id: 'swe-2-flash-medium', name: 'SWE-2 Flash Medium' }]
    })

    const base = describeTaskWorkbenchDeliverAgentField(WORKTREE_ID)
    const enriched = await enrichTaskWorkbenchDeliverAgentField(WORKTREE_ID, base!)

    expect(enriched.modelFields.devin?.options).toContainEqual({
      id: 'swe-2-flash-low',
      label: 'swe-2-flash-low'
    })
    expect(enriched.modelFields.devin?.defaultModel).toBe('swe-2-flash-low')
  })

  it('never reads the host config for agents without a config source', async () => {
    mocks.store.detectedAgentIds = ['codex']

    const base = describeTaskWorkbenchDeliverAgentField(WORKTREE_ID)
    await enrichTaskWorkbenchDeliverAgentField(WORKTREE_ID, base!)

    expect(mocks.readRuntimeAgentCustomModels).not.toHaveBeenCalled()
    // Codex's catalog declares no listModels, so no host probe runs either.
    expect(mocks.discoverRuntimeCommitMessageModels).not.toHaveBeenCalled()
  })

  it('keeps the catalog options when the host read fails', async () => {
    mocks.store.detectedAgentIds = ['codebuddy']
    mocks.readRuntimeAgentCustomModels.mockRejectedValue(new Error('relay gone'))

    const base = describeTaskWorkbenchDeliverAgentField(WORKTREE_ID)
    const enriched = await enrichTaskWorkbenchDeliverAgentField(WORKTREE_ID, base!)

    expect(enriched.modelFields.codebuddy?.options.every((o) => !o.id.startsWith('custom-local:'))).toBe(
      true
    )
  })
})
