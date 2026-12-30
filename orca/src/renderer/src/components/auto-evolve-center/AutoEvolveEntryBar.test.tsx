// @vitest-environment happy-dom

import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  AutoEvolveCenterSnapshot,
  AutoEvolveDecision,
  AutoEvolveItem
} from '../../../../shared/auto-evolve-center-types'
import type { AutoEvolveCenterModel } from './use-auto-evolve-center'
import { AutoEvolveEntryBar } from './AutoEvolveEntryBar'

const NOW = Date.now()

function makeModel(snapshot: AutoEvolveCenterSnapshot): AutoEvolveCenterModel {
  return {
    available: true,
    status: 'ready',
    snapshot,
    error: null,
    stale: false,
    fetchedAt: null,
    attention: null,
    now: NOW,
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
    loadTickLog: vi.fn(async () => null)
  }
}

function makeDecision(overrides: Partial<AutoEvolveDecision> = {}): AutoEvolveDecision {
  return {
    key: 'key-1',
    question: 'Pick a lane?',
    options: ['fast', 'safe'],
    validUntil: NOW + 60_000,
    type: 'technical',
    impact: 'slower',
    recommended: 'safe',
    comparison: {},
    consequence: '',
    evidence: '',
    rollback: '',
    reversibility: '',
    ...overrides
  }
}

function makeItem(overrides: Partial<AutoEvolveItem> = {}): AutoEvolveItem {
  return {
    id: 'item-1',
    repo: 'repo-a',
    issue: 42,
    title: 'Task title',
    state: 'blocked',
    kind: 'decision',
    reason: 'needs choice',
    head: 'abcdef1234567890',
    baselineOk: true,
    authorizationOk: true,
    budgetOk: true,
    ...overrides
  }
}

function makeSnapshot(items: AutoEvolveItem[]): AutoEvolveCenterSnapshot {
  return { runs: [], items, policies: [] }
}

afterEach(cleanup)

describe('AutoEvolveEntryBar attention counts (#392)', () => {
  it('badges live decisions plus reviews and excludes expired groups', () => {
    const snapshot = makeSnapshot([
      makeItem({ id: 'live', decision: makeDecision({ key: 'live' }) }),
      makeItem({
        id: 'expired',
        decision: makeDecision({ key: 'expired', validUntil: NOW - 1_000 })
      }),
      makeItem({ id: 'review-1', kind: 'review', state: 'ReadyForReview', decision: undefined })
    ])
    render(<AutoEvolveEntryBar model={makeModel(snapshot)} tab="tasks" onTabChange={vi.fn()} />)
    // 1 live decision group + 1 review = 2; the expired group is not counted.
    const evolveTab = screen.getByRole('button', { name: /Auto Evolve/ })
    expect(evolveTab).toHaveTextContent('2')
    // The run strip reports the same shared numbers.
    expect(screen.getByTestId('auto-evolve-run-strip')).toHaveTextContent('needs you 2')
  })

  it('deep-links to reviews whenever reviews are pending, else decisions', () => {
    const withReview = makeSnapshot([
      makeItem({ id: 'live', decision: makeDecision({ key: 'live' }) }),
      makeItem({ id: 'review-1', kind: 'review', state: 'ReadyForReview', decision: undefined })
    ])
    const onTabChange = vi.fn()
    const { unmount } = render(
      <AutoEvolveEntryBar model={makeModel(withReview)} tab="tasks" onTabChange={onTabChange} />
    )
    fireEvent.click(screen.getByRole('button', { name: /Review 2 pending/ }))
    expect(onTabChange).toHaveBeenCalledWith('evolve', 'reviews')
    unmount()

    const decisionsOnly = makeSnapshot([
      makeItem({ id: 'live', decision: makeDecision({ key: 'live' }) })
    ])
    const onTabChange2 = vi.fn()
    render(
      <AutoEvolveEntryBar model={makeModel(decisionsOnly)} tab="tasks" onTabChange={onTabChange2} />
    )
    fireEvent.click(screen.getByRole('button', { name: /Review 1 pending/ }))
    expect(onTabChange2).toHaveBeenCalledWith('evolve', 'decisions')
  })
})
