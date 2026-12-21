// @vitest-environment happy-dom

import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  AutoEvolveCenterSnapshot,
  AutoEvolveDecision,
  AutoEvolveItem
} from '../../../../shared/auto-evolve-center-types'
import type { AutoEvolveCenterModel } from './use-auto-evolve-center'
import { DecisionStream } from './DecisionStream'

const NOW = Date.now()

function makeModel(overrides: Partial<AutoEvolveCenterModel> = {}): AutoEvolveCenterModel {
  return {
    available: true,
    status: 'ready',
    snapshot: null,
    error: null,
    now: NOW,
    pending: new Set<string>(),
    refresh: vi.fn(async () => {}),
    pause: vi.fn(async () => true),
    decide: vi.fn(async () => ({ outcomes: {}, applied: [], reported: false })),
    review: vi.fn(async () => true),
    revoke: vi.fn(async () => true),
    saveGoals: vi.fn(async () => true),
    resumePool: vi.fn(async () => true),
    rebindRuntime: vi.fn(async () => true),
    loadTickLog: vi.fn(async () => null),
    ...overrides
  }
}

function makeDecision(overrides: Partial<AutoEvolveDecision> = {}): AutoEvolveDecision {
  return {
    key: 'k1',
    question: 'Pick a lane?',
    options: ['fast', 'safe'],
    validUntil: NOW + 60_000,
    type: 'technical',
    impact: '',
    recommended: 'safe',
    comparison: {},
    consequence: '',
    evidence: 'facts',
    rollback: '',
    reversibility: '',
    ...overrides
  }
}

function makeDecisionItem(id: string, overrides: Partial<AutoEvolveItem> = {}): AutoEvolveItem {
  return {
    id,
    repo: 'repo-a',
    issue: 1,
    title: `Task ${id}`,
    state: 'blocked',
    kind: 'decision',
    reason: 'needs choice',
    head: 'abc123',
    baselineOk: true,
    authorizationOk: true,
    budgetOk: true,
    decision: makeDecision(),
    ...overrides
  }
}

function makeSnapshot(items: AutoEvolveItem[]): AutoEvolveCenterSnapshot {
  return {
    runs: [{ repo: 'repo-a', startsUsed: 0, maxStarts: 5, deadlineAt: NOW + 3_600_000, paused: false }],
    items,
    policies: []
  }
}

afterEach(cleanup)

describe('DecisionStream drawer', () => {
  it('submits the item ids frozen when the drawer opened, not a refreshed group', async () => {
    const model = makeModel()
    const { rerender } = render(
      <DecisionStream model={model} snapshot={makeSnapshot([makeDecisionItem('i1'), makeDecisionItem('i2')])} />
    )

    // Open the drawer through an option card (freezes ids i1+i2).
    fireEvent.click(screen.getByRole('button', { name: /fast/ }))
    await screen.findByTestId('decision-detail-sheet')

    // A poll lands mid-review: the same decision.key gains a third member.
    rerender(
      <DecisionStream
        model={model}
        snapshot={makeSnapshot([
          makeDecisionItem('i1'),
          makeDecisionItem('i2'),
          makeDecisionItem('i3')
        ])}
      />
    )

    fireEvent.click(screen.getByRole('button', { name: 'Confirm decision' }))
    await waitFor(() => expect(model.decide).toHaveBeenCalledTimes(1))
    expect(model.decide).toHaveBeenCalledWith(['i1', 'i2'], 'fast', 'once')
  })

  it('disables confirm when a poll makes every frozen member unready', async () => {
    const model = makeModel()
    const { rerender } = render(
      <DecisionStream model={model} snapshot={makeSnapshot([makeDecisionItem('i1')])} />
    )
    fireEvent.click(screen.getByRole('button', { name: /fast/ }))
    await screen.findByTestId('decision-detail-sheet')
    expect(screen.getByRole('button', { name: 'Confirm decision' })).toBeEnabled()

    rerender(
      <DecisionStream
        model={model}
        snapshot={makeSnapshot([
          makeDecisionItem('i1', { baselineOk: false, authorizationOk: false, budgetOk: false })
        ])}
      />
    )
    expect(screen.getByRole('button', { name: 'Confirm decision' })).toBeDisabled()
  })

  it('keeps confirm disabled for an expired group', async () => {
    const model = makeModel({ now: NOW + 120_000 })
    render(
      <DecisionStream
        model={model}
        snapshot={makeSnapshot([
          makeDecisionItem('i1', { decision: makeDecision({ validUntil: NOW + 60_000 }) })
        ])}
      />
    )
    // Expired groups cannot open the drawer through option cards.
    expect(screen.getByRole('button', { name: /fast/ })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Evidence & rollback' }))
    await screen.findByTestId('decision-detail-sheet')
    expect(screen.getByRole('button', { name: 'Confirm decision' })).toBeDisabled()
  })

  it('keeps confirm disabled while every member fails the pre-resume recheck', async () => {
    const model = makeModel()
    render(
      <DecisionStream
        model={model}
        snapshot={makeSnapshot([
          makeDecisionItem('i1', { baselineOk: false, authorizationOk: false, budgetOk: false })
        ])}
      />
    )
    fireEvent.click(screen.getByRole('button', { name: 'Evidence & rollback' }))
    await screen.findByTestId('decision-detail-sheet')
    expect(screen.getByRole('button', { name: 'Confirm decision' })).toBeDisabled()
    expect(model.decide).not.toHaveBeenCalled()
  })

  it('never preselects the recommendation; confirm waits for an explicit pick', async () => {
    const model = makeModel()
    render(
      <DecisionStream model={model} snapshot={makeSnapshot([makeDecisionItem('i1')])} />
    )
    fireEvent.click(screen.getByRole('button', { name: 'Evidence & rollback' }))
    await screen.findByTestId('decision-detail-sheet')
    // 'safe' is recommended but only carries the marker badge — no radio checked.
    expect(screen.getByRole('radio', { name: /safe/ })).toHaveAttribute(
      'aria-checked',
      'false'
    )
    expect(screen.getByRole('button', { name: 'Confirm decision' })).toBeDisabled()
    fireEvent.click(screen.getByRole('radio', { name: /fast/ }))
    expect(screen.getByRole('button', { name: 'Confirm decision' })).toBeEnabled()
  })

  it('blocks a stale submit with a reason when the group was handled elsewhere', async () => {
    const model = makeModel()
    const { rerender } = render(
      <DecisionStream model={model} snapshot={makeSnapshot([makeDecisionItem('i1')])} />
    )
    fireEvent.click(screen.getByRole('button', { name: /fast/ }))
    await screen.findByTestId('decision-detail-sheet')

    // Another window answered: the item is no longer a pending decision.
    rerender(
      <DecisionStream
        model={model}
        snapshot={makeSnapshot([
          makeDecisionItem('i1', { kind: 'notification', decision: undefined })
        ])}
      />
    )
    expect(screen.getByRole('button', { name: 'Confirm decision' })).toBeDisabled()
    expect(screen.getByText(/no longer pending/i)).toBeInTheDocument()
    expect(model.decide).not.toHaveBeenCalled()
  })

  it('shows the per-item receipt when a group submit partially applies', async () => {
    const model = makeModel({
      decide: vi.fn(async () => ({
        outcomes: { i1: 'applied', i2: 'recheck_failed' },
        applied: ['i1'],
        reported: true
      }))
    })
    render(
      <DecisionStream
        model={model}
        snapshot={makeSnapshot([makeDecisionItem('i1'), makeDecisionItem('i2')])}
      />
    )
    fireEvent.click(screen.getByRole('button', { name: /fast/ }))
    await screen.findByTestId('decision-detail-sheet')
    fireEvent.click(screen.getByRole('button', { name: 'Confirm decision' }))
    await screen.findByTestId('decision-result')
    expect(screen.getByText('Resumed')).toBeInTheDocument()
    expect(screen.getByText('Pre-resume recheck failed')).toBeInTheDocument()
  })
})

describe('DecisionStream deep link', () => {
  it('opens the drawer on the exact group for a matched request', async () => {
    const model = makeModel()
    render(
      <DecisionStream
        model={model}
        snapshot={makeSnapshot([
          makeDecisionItem('i1'),
          makeDecisionItem('i2', { decision: makeDecision({ key: 'k2', question: 'Other?' }) })
        ])}
        requestedDecision={{ key: 'k1', question: 'Pick a lane?', nonce: 1 }}
      />
    )
    await screen.findByTestId('decision-detail-sheet')
    expect(
      within(screen.getByTestId('decision-detail-sheet')).getByText('Pick a lane?')
    ).toBeInTheDocument()
    const card = document.querySelector('[data-decision-key="k1"]')
    expect(card?.className).toContain('ring-2')
  })

  it('reports missing, expired and drifted targets without selecting another', async () => {
    const model = makeModel({ now: NOW + 120_000 })
    const { rerender } = render(
      <DecisionStream
        model={model}
        snapshot={makeSnapshot([makeDecisionItem('i1')])}
        requestedDecision={{ key: 'gone', question: 'Handled?', nonce: 1 }}
      />
    )
    expect(await screen.findByTestId('decision-navigation-notice')).toHaveAttribute(
      'data-notice-status',
      'missing'
    )
    expect(screen.queryByTestId('decision-detail-sheet')).toBeNull()

    rerender(
      <DecisionStream
        model={model}
        snapshot={makeSnapshot([
          makeDecisionItem('i1', { decision: makeDecision({ validUntil: NOW + 60_000 }) })
        ])}
        requestedDecision={{ key: 'k1', question: 'Pick a lane?', nonce: 2 }}
      />
    )
    expect(await screen.findByTestId('decision-navigation-notice')).toHaveAttribute(
      'data-notice-status',
      'expired'
    )

    rerender(
      <DecisionStream
        model={model}
        snapshot={makeSnapshot([
          makeDecisionItem('i3', {
            decision: makeDecision({ validUntil: NOW + 200_000 })
          })
        ])}
        requestedDecision={{ key: 'k1', signature: 'stale-signature', nonce: 3 }}
      />
    )
    expect(await screen.findByTestId('decision-navigation-notice')).toHaveAttribute(
      'data-notice-status',
      'changed'
    )
    expect(screen.queryByTestId('decision-detail-sheet')).toBeNull()
  })
})
