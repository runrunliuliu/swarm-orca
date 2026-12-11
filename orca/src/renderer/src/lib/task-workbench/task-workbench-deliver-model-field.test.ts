import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  describeTaskWorkbenchDeliverModel,
  resolveTaskWorkbenchDeliverAgent
} from './task-workbench-deliver-model-field'

// Issue #244: the confirmation's model row is catalog-gated. This module is the
// only place that decides whether the row exists, so the gate is tested here
// rather than through hand-built `modelField` props in the confirm suite.
const mocks = vi.hoisted(() => {
  const store: {
    settings: {
      defaultTuiAgent?: string | null
      disabledTuiAgents?: string[]
      deliveryModels?: Record<string, string>
    }
    detectedAgentIds: string[]
    remoteDetectedAgentIds: Record<string, string[]>
  } = { settings: {}, detectedAgentIds: [], remoteDetectedAgentIds: {} }
  return { store, getConnectionId: vi.fn() }
})

vi.mock('@/store', () => ({ useAppStore: { getState: () => mocks.store } }))

vi.mock('@/lib/connection-context', () => ({ getConnectionId: mocks.getConnectionId }))

const WORKTREE_ID = 'repo-1::/work/tree'

beforeEach(() => {
  vi.clearAllMocks()
  mocks.store.settings = {}
  mocks.store.detectedAgentIds = []
  mocks.store.remoteDetectedAgentIds = {}
  mocks.getConnectionId.mockReturnValue(null)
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

describe('describeTaskWorkbenchDeliverModel', () => {
  it('offers no field for an agent whose catalog has no launch-time model flag', () => {
    // Aider is detected (so a Deliver launch would start it) but has no
    // session-option catalog, so `launchAgentInNewTab` cannot apply a model.
    mocks.store.detectedAgentIds = ['aider']

    expect(describeTaskWorkbenchDeliverModel(WORKTREE_ID)).toBeNull()
  })

  it('offers the catalog ids and prefills the persisted default', () => {
    mocks.store.detectedAgentIds = ['codex']
    mocks.store.settings.deliveryModels = { codex: 'gpt-5.6-sol' }

    const field = describeTaskWorkbenchDeliverModel(WORKTREE_ID)

    expect(field?.agent).toBe('codex')
    expect(field?.options.some((option) => option.id === 'gpt-5.6-sol')).toBe(true)
    expect(field?.defaultModel).toBe('gpt-5.6-sol')
    // The default is already a catalog id, so it must not be added twice.
    expect(field?.options.filter((option) => option.id === 'gpt-5.6-sol')).toHaveLength(1)
  })

  it('keeps a persisted id the catalog does not list, so the default stays selectable', () => {
    mocks.store.detectedAgentIds = ['codex']
    mocks.store.settings.deliveryModels = { codex: '  local:custom  ' }

    const field = describeTaskWorkbenchDeliverModel(WORKTREE_ID)

    expect(field?.options).toContainEqual({ id: 'local:custom', label: 'local:custom' })
    expect(field?.defaultModel).toBe('local:custom')
  })
})
