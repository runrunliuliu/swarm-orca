import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  describeTaskWorkbenchDeliverAgentField,
  describeTaskWorkbenchDeliverAgents,
  describeTaskWorkbenchDeliverModel,
  resolveTaskWorkbenchDeliverAgent
} from './task-workbench-deliver-model-field'
import {
  enrichTaskWorkbenchDeliverAgentField,
  validateTaskWorkbenchDeliverModel
} from './task-workbench-deliver-model-read'
import type { QuotaRoutingCandidatesResult } from '../../../../shared/agent-quota-routing-types'

// Issues #244/#250/#289: the confirmation's model row is catalog-gated, the
// agent picker lists the executing host's candidates, and the options come
// from the host's quota-routing config — or its #250 fallback when that
// config is absent. This module pair is the only place that decides all of
// it, so the gates are tested here rather than through hand-built props.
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
    discoverRuntimeCommitMessageModels: vi.fn(),
    readRuntimeAgentQuotaRoutingCandidates: vi.fn()
  }
})

vi.mock('@/store', () => ({ useAppStore: { getState: () => mocks.store } }))

vi.mock('@/lib/connection-context', () => ({ getConnectionId: mocks.getConnectionId }))

vi.mock('@/runtime/runtime-git-client', () => ({
  readRuntimeAgentCustomModels: mocks.readRuntimeAgentCustomModels,
  discoverRuntimeCommitMessageModels: mocks.discoverRuntimeCommitMessageModels
}))

vi.mock('@/runtime/runtime-agent-quota-routing-client', () => ({
  readRuntimeAgentQuotaRoutingCandidates: mocks.readRuntimeAgentQuotaRoutingCandidates
}))

const WORKTREE_ID = 'repo-1::/work/tree'

function quotaLoaded(
  candidates: QuotaRoutingCandidatesResult['candidates']
): QuotaRoutingCandidatesResult {
  return { status: 'loaded', candidates }
}

function candidate(
  agent: string,
  profile: string,
  overrides: Partial<QuotaRoutingCandidatesResult['candidates'][number]> = {}
): QuotaRoutingCandidatesResult['candidates'][number] {
  return {
    candidateId: `${agent}:${profile}`,
    agent,
    profile,
    enabled: true,
    ...overrides
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.store.settings = {}
  mocks.store.detectedAgentIds = []
  mocks.store.remoteDetectedAgentIds = {}
  mocks.store.getKnownWorktreeById = undefined
  mocks.getConnectionId.mockReturnValue(null)
  mocks.readRuntimeAgentCustomModels.mockResolvedValue({ ok: true, models: [] })
  mocks.discoverRuntimeCommitMessageModels.mockResolvedValue({ success: false, error: 'no probe' })
  mocks.readRuntimeAgentQuotaRoutingCandidates.mockResolvedValue({
    status: 'unsupported',
    candidates: []
  })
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

    expect(agents).toEqual(['codex', 'aider', 'codebuddy'])
    expect(resolvedAgent).toBe('codebuddy')
  })

  it('drops disabled agents from the candidates', () => {
    mocks.store.detectedAgentIds = ['codex', 'codebuddy']
    mocks.store.settings.disabledTuiAgents = ['codex']

    expect(describeTaskWorkbenchDeliverAgents(WORKTREE_ID).agents).toEqual(['codebuddy'])
  })
})

describe('describeTaskWorkbenchDeliverModel', () => {
  it('offers no field for an agent whose catalog has no launch-time model flag', () => {
    expect(describeTaskWorkbenchDeliverModel('aider')).toBeNull()
  })

  it('opens every model-capable row in loading with no options or backfill', () => {
    mocks.store.settings.deliveryModels = { codex: 'gpt-5.6-sol' }

    const field = describeTaskWorkbenchDeliverModel('codex')

    expect(field).toEqual({ agent: 'codex', state: 'loading', options: [] })
  })
})

describe('describeTaskWorkbenchDeliverAgentField', () => {
  it('returns null when the host detected no agent', () => {
    expect(describeTaskWorkbenchDeliverAgentField(WORKTREE_ID)).toBeNull()
  })

  it('carries every candidate with its own loading model row', () => {
    mocks.store.detectedAgentIds = ['aider', 'codebuddy']

    const field = describeTaskWorkbenchDeliverAgentField(WORKTREE_ID)

    expect(field?.agents).toEqual(['aider', 'codebuddy'])
    expect(field?.resolvedAgent).toBe('aider')
    expect(field?.modelFields.codebuddy).toEqual({
      agent: 'codebuddy',
      state: 'loading',
      options: []
    })
    expect(field?.modelFields.aider).toBeUndefined()
  })
})

describe('enrichTaskWorkbenchDeliverAgentField — quota routing loaded', () => {
  it('offers only the enabled candidates as launch ids, deduped, config order', async () => {
    mocks.store.detectedAgentIds = ['codex']
    mocks.readRuntimeAgentQuotaRoutingCandidates.mockResolvedValue(
      quotaLoaded([
        candidate('codex', 'fast', { modelId: 'gpt-5.6-sol' }),
        candidate('codex', 'deep', { modelId: 'gpt-5.6-terra' }),
        candidate('codex', 'off', { modelId: 'gpt-5.6-sol', enabled: false }),
        candidate('codex', 'alias-of-fast', { modelId: 'gpt-5.6-sol' }),
        candidate('claude', 'other-agent', { modelId: 'claude-x' })
      ])
    )

    const base = describeTaskWorkbenchDeliverAgentField(WORKTREE_ID)
    const enriched = await enrichTaskWorkbenchDeliverAgentField(WORKTREE_ID, base!)

    const row = enriched.modelFields.codex
    expect(row?.state).toBe('ready')
    expect(row?.source).toBe('quota-routing')
    expect(row?.options).toEqual([
      { id: 'gpt-5.6-sol', label: 'fast' },
      { id: 'gpt-5.6-terra', label: 'deep' }
    ])
    // A `loaded` host is authoritative: no catalog seed, no probe, no config read.
    expect(mocks.readRuntimeAgentCustomModels).not.toHaveBeenCalled()
    expect(mocks.discoverRuntimeCommitMessageModels).not.toHaveBeenCalled()
  })

  it('backfills the persisted default only while it is a current option', async () => {
    mocks.store.detectedAgentIds = ['codex']
    mocks.store.settings.deliveryModels = { codex: 'gpt-5.6-terra' }
    mocks.readRuntimeAgentQuotaRoutingCandidates.mockResolvedValue(
      quotaLoaded([
        candidate('codex', 'fast', { modelId: 'gpt-5.6-sol' }),
        candidate('codex', 'deep', { modelId: 'gpt-5.6-terra' })
      ])
    )

    const base = describeTaskWorkbenchDeliverAgentField(WORKTREE_ID)
    const enriched = await enrichTaskWorkbenchDeliverAgentField(WORKTREE_ID, base!)

    expect(enriched.modelFields.codex?.defaultModel).toBe('gpt-5.6-terra')
  })

  it('does not backfill a persisted id a Reload removed from the candidates', async () => {
    mocks.store.detectedAgentIds = ['codex']
    mocks.store.settings.deliveryModels = { codex: 'gpt-5.6-deleted' }
    mocks.readRuntimeAgentQuotaRoutingCandidates.mockResolvedValue(
      quotaLoaded([candidate('codex', 'fast', { modelId: 'gpt-5.6-sol' })])
    )

    const base = describeTaskWorkbenchDeliverAgentField(WORKTREE_ID)
    const enriched = await enrichTaskWorkbenchDeliverAgentField(WORKTREE_ID, base!)

    expect(enriched.modelFields.codex?.defaultModel).toBeUndefined()
    expect(enriched.modelFields.codex?.options.map((o) => o.id)).toEqual(['gpt-5.6-sol'])
  })

  it('distinguishes no candidates, all disabled and unmapped enabled rows', async () => {
    mocks.store.detectedAgentIds = ['codex', 'devin', 'pi']
    mocks.readRuntimeAgentQuotaRoutingCandidates.mockResolvedValue(
      quotaLoaded([
        // codex: only disabled → all-disabled
        candidate('codex', 'off', { modelId: 'gpt-x', enabled: false }),
        // devin: enabled but empty profile → unmapped
        candidate('devin', '   '),
        // pi: nothing at all → no-candidates
        candidate('claude', 'other', { modelId: 'claude-x' })
      ])
    )

    const base = describeTaskWorkbenchDeliverAgentField(WORKTREE_ID)
    const enriched = await enrichTaskWorkbenchDeliverAgentField(WORKTREE_ID, base!)

    expect(enriched.modelFields.codex?.emptyReason).toBe('all-disabled')
    expect(enriched.modelFields.devin?.emptyReason).toBe('unmapped')
    expect(enriched.modelFields.pi?.emptyReason).toBe('no-candidates')
    for (const agent of ['codex', 'devin', 'pi'] as const) {
      expect(enriched.modelFields[agent]?.options).toEqual([])
    }
  })

  it('prefixes only CodeBuddy ids its own models.json confirmed as local', async () => {
    mocks.store.detectedAgentIds = ['codebuddy']
    mocks.readRuntimeAgentQuotaRoutingCandidates.mockResolvedValue(
      quotaLoaded([
        candidate('codebuddy', 'local-one', { modelId: 'my-local-model' }),
        candidate('codebuddy', 'native', { modelId: 'gpt-5.6-sol' }),
        candidate('codebuddy', 'already', { modelId: 'custom-local:prefixed' })
      ])
    )
    mocks.readRuntimeAgentCustomModels.mockResolvedValue({
      ok: true,
      models: [{ id: 'my-local-model', name: 'My Local Model' }]
    })

    const base = describeTaskWorkbenchDeliverAgentField(WORKTREE_ID)
    const enriched = await enrichTaskWorkbenchDeliverAgentField(WORKTREE_ID, base!)

    expect(enriched.modelFields.codebuddy?.options).toEqual([
      { id: 'custom-local:my-local-model', label: 'local-one' },
      { id: 'gpt-5.6-sol', label: 'native' },
      { id: 'custom-local:prefixed', label: 'already' }
    ])
  })

  it('marks every row error on invalid or error reads and never borrows a fallback', async () => {
    mocks.store.detectedAgentIds = ['codex', 'devin']
    mocks.readRuntimeAgentQuotaRoutingCandidates.mockResolvedValue({
      status: 'invalid',
      error: 'bad config',
      candidates: []
    })

    const base = describeTaskWorkbenchDeliverAgentField(WORKTREE_ID)
    const enriched = await enrichTaskWorkbenchDeliverAgentField(WORKTREE_ID, base!)

    expect(enriched.modelFields.codex).toEqual({ agent: 'codex', state: 'error', options: [] })
    expect(enriched.modelFields.devin).toEqual({ agent: 'devin', state: 'error', options: [] })
    expect(mocks.readRuntimeAgentCustomModels).not.toHaveBeenCalled()
    expect(mocks.discoverRuntimeCommitMessageModels).not.toHaveBeenCalled()
  })
})

describe('enrichTaskWorkbenchDeliverAgentField — #250 fallback', () => {
  it('uses the host config and live probe, never the static catalog', async () => {
    mocks.store.detectedAgentIds = ['devin']
    mocks.discoverRuntimeCommitMessageModels.mockResolvedValue({
      success: true,
      models: [{ id: 'claude-opus-4.5', label: 'Claude Opus 4.5' }]
    })

    const base = describeTaskWorkbenchDeliverAgentField(WORKTREE_ID)
    const enriched = await enrichTaskWorkbenchDeliverAgentField(WORKTREE_ID, base!)

    expect(enriched.modelFields.devin?.source).toBe('host-config')
    expect(enriched.modelFields.devin?.options).toEqual([
      { id: 'claude-opus-4.5', label: 'Claude Opus 4.5' }
    ])
  })

  it('replaces the candidates with an exclusive pin file and skips the probe', async () => {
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

    expect(enriched.modelFields.devin?.options).toEqual([
      { id: 'swe-2-flash-medium', label: 'SWE-2 Flash Medium' },
      { id: 'deepseek-v4.1-flash-high', label: 'DeepSeek V4.1 Flash High' }
    ])
    expect(mocks.discoverRuntimeCommitMessageModels).not.toHaveBeenCalled()
  })

  it('does not backfill a persisted id the host no longer lists', async () => {
    mocks.store.detectedAgentIds = ['devin']
    mocks.store.settings.deliveryModels = { devin: 'swe-2-flash-low' }
    mocks.readRuntimeAgentCustomModels.mockResolvedValue({
      ok: true,
      models: [{ id: 'swe-2-flash-medium', name: 'SWE-2 Flash Medium' }]
    })

    const base = describeTaskWorkbenchDeliverAgentField(WORKTREE_ID)
    const enriched = await enrichTaskWorkbenchDeliverAgentField(WORKTREE_ID, base!)

    expect(enriched.modelFields.devin?.options).toEqual([
      { id: 'swe-2-flash-medium', label: 'SWE-2 Flash Medium' }
    ])
    expect(enriched.modelFields.devin?.defaultModel).toBeUndefined()
  })

  it('states unavailable when the fallback finds nothing', async () => {
    mocks.store.detectedAgentIds = ['codex']

    const base = describeTaskWorkbenchDeliverAgentField(WORKTREE_ID)
    const enriched = await enrichTaskWorkbenchDeliverAgentField(WORKTREE_ID, base!)

    expect(enriched.modelFields.codex?.state).toBe('ready')
    expect(enriched.modelFields.codex?.emptyReason).toBe('unavailable')
  })
})

describe('validateTaskWorkbenchDeliverModel', () => {
  it('always allows the agent default', async () => {
    await expect(validateTaskWorkbenchDeliverModel(WORKTREE_ID, 'codex', '')).resolves.toBe(true)
    await expect(validateTaskWorkbenchDeliverModel(WORKTREE_ID, 'codex', '  ')).resolves.toBe(
      true
    )
  })

  it('accepts a model still present in the loaded candidates', async () => {
    mocks.readRuntimeAgentQuotaRoutingCandidates.mockResolvedValue(
      quotaLoaded([candidate('codex', 'fast', { modelId: 'gpt-5.6-sol' })])
    )

    await expect(
      validateTaskWorkbenchDeliverModel(WORKTREE_ID, 'codex', 'gpt-5.6-sol')
    ).resolves.toBe(true)
    await expect(
      validateTaskWorkbenchDeliverModel(WORKTREE_ID, 'codex', 'gpt-5.6-gone')
    ).resolves.toBe(false)
  })

  it('refuses when a Reload removed the picked candidate', async () => {
    mocks.readRuntimeAgentQuotaRoutingCandidates.mockResolvedValue(
      quotaLoaded([candidate('codex', 'other', { modelId: 'gpt-5.6-terra' })])
    )

    await expect(
      validateTaskWorkbenchDeliverModel(WORKTREE_ID, 'codex', 'gpt-5.6-sol')
    ).resolves.toBe(false)
  })

  it('reads codebuddy local ids only when validating a codebuddy model', async () => {
    mocks.readRuntimeAgentQuotaRoutingCandidates.mockResolvedValue(
      quotaLoaded([
        candidate('codebuddy', 'local-one', { modelId: 'my-local-model' }),
        candidate('codex', 'fast', { modelId: 'gpt-5.6-sol' })
      ])
    )
    mocks.readRuntimeAgentCustomModels.mockResolvedValue({
      ok: true,
      models: [{ id: 'my-local-model', name: 'My Local Model' }]
    })

    await expect(
      validateTaskWorkbenchDeliverModel(WORKTREE_ID, 'codex', 'gpt-5.6-sol')
    ).resolves.toBe(true)
    expect(mocks.readRuntimeAgentCustomModels).not.toHaveBeenCalled()

    await expect(
      validateTaskWorkbenchDeliverModel(WORKTREE_ID, 'codebuddy', 'custom-local:my-local-model')
    ).resolves.toBe(true)
    expect(mocks.readRuntimeAgentCustomModels).toHaveBeenCalledTimes(1)
  })

  it('keeps the #250 compat contract on missing/unsupported hosts', async () => {
    mocks.readRuntimeAgentQuotaRoutingCandidates.mockResolvedValue({
      status: 'missing',
      candidates: []
    })

    await expect(
      validateTaskWorkbenchDeliverModel(WORKTREE_ID, 'codex', 'anything-goes')
    ).resolves.toBe(true)
  })

  it('refuses when the host read fails — membership cannot be proven', async () => {
    mocks.readRuntimeAgentQuotaRoutingCandidates.mockResolvedValue({
      status: 'error',
      error: 'timeout',
      candidates: []
    })

    await expect(
      validateTaskWorkbenchDeliverModel(WORKTREE_ID, 'codex', 'gpt-5.6-sol')
    ).resolves.toBe(false)
  })
})
