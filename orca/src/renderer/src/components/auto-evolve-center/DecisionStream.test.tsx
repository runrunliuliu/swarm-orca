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
    resumePool: vi.fn(async () => true),
    rebindRuntime: vi.fn(async () => true),
    renewAuthorization: vi.fn(async () => true),
    takeover: vi.fn(async () => true),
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
    runs: [
      { repo: 'repo-a', startsUsed: 0, maxStarts: 5, deadlineAt: NOW + 3_600_000, paused: false }
    ],
    items,
    policies: []
  }
}

afterEach(cleanup)

describe('DecisionStream drawer', () => {
  it('submits the item ids frozen when the drawer opened, not a refreshed group', async () => {
    const model = makeModel()
    const { rerender } = render(
      <DecisionStream
        model={model}
        snapshot={makeSnapshot([makeDecisionItem('i1'), makeDecisionItem('i2')])}
      />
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

  it('opens the exact requested decision when fresh, and warns without selecting another when missing/expired/changed', async () => {
    const model = makeModel()
    const snapshot = makeSnapshot([
      makeDecisionItem('i1', { decision: makeDecision({ key: 'k1', question: 'First question?' }) }),
      makeDecisionItem('i2', { decision: makeDecision({ key: 'k2', question: 'Second question?' }) })
    ])
    const onDismiss = vi.fn()

    // Fresh match with openEvidence opens k2 directly, rings its card, and consumes the request.
    const { rerender } = render(
      <DecisionStream
        model={model}
        snapshot={snapshot}
        onDismissRequestedDecision={onDismiss}
        requestedDecision={{ key: 'k2', question: 'Second question?', openEvidence: true, refreshing: false, nonce: 1 }}
      />
    )
    const sheet = await screen.findByTestId('decision-detail-sheet')
    expect(within(sheet).getByText('Second question?')).toBeInTheDocument()
    const card = document.querySelector('[data-decision-key="k2"]')
    expect(card?.className).toContain('ring-2')
    expect(onDismiss).toHaveBeenCalledTimes(1)

    // Missing (already handled) target shows alert and does NOT open k1 or k2.
    rerender(
      <DecisionStream
        model={model}
        snapshot={snapshot}
        onDismissRequestedDecision={onDismiss}
        requestedDecision={{ key: 'handled-key', question: 'Handled item', openEvidence: true, refreshing: false, nonce: 2 }}
      />
    )
    const missingNotice = screen.getByTestId('decision-navigation-notice')
    expect(missingNotice).toHaveAttribute('data-notice-status', 'missing')
    expect(missingNotice).toHaveTextContent('Handled item')
    expect(screen.queryByTestId('decision-detail-sheet')).toBeNull()

    // Expired target shows alert instead of auto-opening.
    rerender(
      <DecisionStream
        model={makeModel({ now: NOW + 120_000 })}
        snapshot={snapshot}
        onDismissRequestedDecision={onDismiss}
        requestedDecision={{ key: 'k1', question: 'First question?', openEvidence: true, refreshing: false, nonce: 3 }}
      />
    )
    const expiredNotice = screen.getByTestId('decision-navigation-notice')
    expect(expiredNotice).toHaveAttribute('data-notice-status', 'expired')
    expect(screen.queryByTestId('decision-detail-sheet')).toBeNull()

    // Version changed target shows alert instead of auto-opening.
    rerender(
      <DecisionStream
        model={model}
        snapshot={snapshot}
        onDismissRequestedDecision={onDismiss}
        requestedDecision={{
          key: 'k1',
          signature: 'outdated-signature',
          question: 'First question?',
          openEvidence: true,
          refreshing: false,
          nonce: 4
        }}
      />
    )
    const changedNotice = screen.getByTestId('decision-navigation-notice')
    expect(changedNotice).toHaveAttribute('data-notice-status', 'changed')
    expect(screen.queryByTestId('decision-detail-sheet')).toBeNull()
  })

  it('refuses to evaluate a requested decision when the snapshot re-read failed', async () => {
    const model = makeModel()
    const snapshot = makeSnapshot([
      makeDecisionItem('i1', { decision: makeDecision({ key: 'k1', question: 'First question?' }) })
    ])
    render(
      <DecisionStream
        model={model}
        snapshot={snapshot}
        requestedDecision={{ key: 'k1', question: 'First question?', openEvidence: true, refreshing: false, refreshFailed: true, nonce: 1 }}
      />
    )
    const notice = screen.getByTestId('decision-navigation-notice')
    expect(notice).toHaveAttribute('data-notice-status', 'refresh-failed')
    expect(screen.queryByTestId('decision-detail-sheet')).toBeNull()
  })

  it('orders cards by the shared attention ranking and keeps expired last', () => {
    const model = makeModel()
    // Partition order is size-then-deadline: the expired two-member group
    // sorts first there, but the attention ranking must push it last and
    // order the live groups by impact.
    const expired = [
      makeDecisionItem('e1', {
        decision: makeDecision({ key: 'exp', validUntil: NOW - 1_000 })
      }),
      makeDecisionItem('e2', {
        decision: makeDecision({ key: 'exp', validUntil: NOW - 1_000 })
      })
    ]
    const lowImpact = makeDecisionItem('l1', {
      decision: makeDecision({ key: 'low', impact: 'low', validUntil: NOW + 30 * 60_000 })
    })
    const highImpact = makeDecisionItem('h1', {
      decision: makeDecision({ key: 'high', impact: 'high', validUntil: NOW + 50 * 60_000 })
    })
    render(
      <DecisionStream model={model} snapshot={makeSnapshot([...expired, lowImpact, highImpact])} />
    )
    const keys = screen
      .getAllByTestId('decision-group-card')
      .map((card) => card.getAttribute('data-decision-key'))
    expect(keys).toEqual(['high', 'low', 'exp'])
    // The expired card still carries its badge — expiry is shown, not hidden.
    expect(screen.getByText('Expired')).toBeInTheDocument()
  })

  it('disables every confirm path while the snapshot is stale', async () => {
    const model = makeModel({ stale: true })
    render(<DecisionStream model={model} snapshot={makeSnapshot([makeDecisionItem('i1')])} />)
    expect(screen.getByRole('button', { name: /fast/ })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Choose…' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Evidence & rollback' }))
    await screen.findByTestId('decision-detail-sheet')
    expect(screen.getByRole('button', { name: 'Confirm decision' })).toBeDisabled()
    expect(model.decide).not.toHaveBeenCalled()
  })
})
