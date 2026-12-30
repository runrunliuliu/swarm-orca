// @vitest-environment happy-dom

import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AUTO_EVOLVE_DELIVERY_ALLOW_KEYS,
  AUTO_EVOLVE_DELIVERY_SCHEMA_VERSION,
  type AutoEvolveDeliveryPolicy
} from '../../../../shared/auto-evolve-delivery-contract'
import type {
  AutoEvolveCenterSnapshot,
  AutoEvolveDeliveryPolicyEntry
} from '../../../../shared/auto-evolve-center-types'
import type { TaskWorkbenchDeliverModelField } from '@/lib/task-workbench/task-workbench-deliver-model-field'
import { readLocalDeliverModelField } from '@/lib/task-workbench/task-workbench-deliver-model-read'
import { autoEvolveDeliveryDraftFromPolicy } from './auto-evolve-delivery-settings-model'
import type { AutoEvolveCenterModel } from './use-auto-evolve-center'
import { DeliverySettingsView } from './DeliverySettingsView'

vi.mock('@/store', () => ({
  useAppStore: (selector: (state: unknown) => unknown) =>
    selector({
      detectedAgentIds: ['claude', 'codex'],
      settings: {
        disabledTuiAgents: [],
        defaultTuiAgent: null,
        deliveryModels: { claude: 'claude-opus-4.5' }
      }
    })
}))

vi.mock('@/lib/task-workbench/task-workbench-deliver-model-read', () => ({
  readLocalDeliverModelField: vi.fn()
}))

const readModelField = vi.mocked(readLocalDeliverModelField)

function makeModel(overrides: Partial<AutoEvolveCenterModel> = {}): AutoEvolveCenterModel {
  return {
    available: true,
    status: 'ready',
    snapshot: null,
    error: null,
    stale: false,
    fetchedAt: null,
    attention: null,
    now: Date.now(),
    pending: new Set<string>(),
    refresh: vi.fn(async () => true),
    pause: vi.fn(async () => true),
    decide: vi.fn(async () => ({ outcomes: {}, applied: [], reported: false })),
    review: vi.fn(async () => true),
    revoke: vi.fn(async () => true),
    saveGoals: vi.fn(async () => true),
    saveDelivery: vi.fn(async () => true),
    resumePool: vi.fn(async () => true),
    resumeGlobal: vi.fn(async () => true),
    rebindRuntime: vi.fn(async () => true),
    renewAuthorization: vi.fn(async () => true),
    takeover: vi.fn(async () => true),
    authorizeRetry: vi.fn(async () => true),
    taskReverify: vi.fn(async () => true),
    taskReview: vi.fn(async () => true),
    taskSyncDelivery: vi.fn(async () => true),
    deliveryPromote: vi.fn(async () => true),
    deliveryRetry: vi.fn(async () => true),
    loadTickLog: vi.fn(async () => null),
    ...overrides
  }
}

function makePolicy(overrides: Partial<AutoEvolveDeliveryPolicy> = {}): AutoEvolveDeliveryPolicy {
  return {
    schemaVersion: AUTO_EVOLVE_DELIVERY_SCHEMA_VERSION,
    revision: 2,
    enabled: true,
    agent: 'codex',
    model: 'retired-model',
    target: { repo: 'repo-1', remote: 'origin', branch: 'main' },
    integration: 'pr',
    allow: autoEvolveDeliveryDraftFromPolicy(null).allow,
    maxConcurrent: 1,
    maxRetries: 2,
    source: 'state-dir',
    ...overrides
  }
}

function makeEntry(overrides: Partial<AutoEvolveDeliveryPolicyEntry> = {}): AutoEvolveDeliveryPolicyEntry {
  return {
    repo: 'id:repo-1',
    project: 'example/demo',
    configured: true,
    policy: makePolicy(),
    ...overrides
  }
}

function makeSnapshot(delivery: AutoEvolveDeliveryPolicyEntry[]): AutoEvolveCenterSnapshot {
  return { runs: [], items: [], policies: [], delivery }
}

function readyField(agent: 'claude' | 'codex', ids: string[]): TaskWorkbenchDeliverModelField {
  return {
    agent,
    state: 'ready',
    source: 'host-config',
    options: ids.map((id) => ({ id, label: id }))
  }
}

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('DeliverySettingsView', () => {
  it('surfaces a view-mode fix entry for a stale model, and agent switch clears it on save', async () => {
    readModelField.mockImplementation(async (agent) =>
      agent === 'codex'
        ? readyField('codex', ['gpt-5.3-codex'])
        : readyField('claude', ['claude-opus-4.5'])
    )
    const model = makeModel()
    render(
      <DeliverySettingsView model={model} snapshot={makeSnapshot([makeEntry()])} />
    )

    // View mode: the persisted model is not in the host's ready options.
    const fixesView = await screen.findByTestId('ae-delivery-fixes-view')
    expect(within(fixesView).getByText(/not in the current options/)).toBeInTheDocument()

    fireEvent.click(within(fixesView).getByRole('button', { name: 'Edit delivery' }))
    const editor = await screen.findByTestId('ae-delivery-editor')
    const selects = within(editor).getAllByRole('combobox')
    // agent, model, integration — in document order.
    fireEvent.change(selects[0], { target: { value: 'claude' } })
    await waitFor(() =>
      expect(readModelField).toHaveBeenCalledWith('claude')
    )

    fireEvent.click(within(editor).getByRole('button', { name: 'Save policy' }))
    await waitFor(() =>
      expect(model.saveDelivery).toHaveBeenCalledWith(
        'id:repo-1',
        expect.objectContaining({ agent: 'claude', model: null })
      )
    )
  })

  it('shows a target-missing fix in view mode and saving enabled never implies allow flags', async () => {
    readModelField.mockResolvedValue(readyField('codex', ['gpt-5.3-codex', 'retired-model']))
    const model = makeModel()
    render(
      <DeliverySettingsView
        model={model}
        snapshot={makeSnapshot([
          makeEntry({ policy: makePolicy({ target: null, model: null }) })
        ])}
      />
    )

    const fixesView = await screen.findByTestId('ae-delivery-fixes-view')
    expect(within(fixesView).getByText(/no target branch/)).toBeInTheDocument()

    fireEvent.click(within(fixesView).getByRole('button', { name: 'Edit delivery' }))
    const editor = await screen.findByTestId('ae-delivery-editor')
    fireEvent.click(within(editor).getByRole('button', { name: 'Save policy' }))
    await waitFor(() => expect(model.saveDelivery).toHaveBeenCalledTimes(1))
    const [, input] = vi.mocked(model.saveDelivery).mock.calls[0]
    expect(input.enabled).toBe(true)
    expect(input.target).toBeNull()
    for (const key of AUTO_EVOLVE_DELIVERY_ALLOW_KEYS) {
      expect(input.allow[key]).toBe(false)
    }
  })
})
