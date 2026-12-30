// @vitest-environment happy-dom

import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  AutoEvolveCenterSnapshot,
  AutoEvolveDecision,
  AutoEvolveItem,
  AutoEvolveRun
} from '../../../../shared/auto-evolve-center-types'
import type { AutoEvolveCenterModel } from './use-auto-evolve-center'
import { AutoEvolveRunStrip } from './AutoEvolveRunStrip'
import { CenterOverview } from './CenterOverview'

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

function makeItem(overrides: Partial<AutoEvolveItem> = {}): AutoEvolveItem {
  return {
    id: 'item-1',
    repo: 'id:repo-uuid',
    project: 'example/project',
    issue: 331,
    title: 'Overview readability',
    state: 'ReadyForReview',
    kind: 'review',
    reason: 'low-risk verified delivery',
    head: 'feedface1234',
    poolId: 'pool-a',
    agent: 'devin',
    modelId: 'swe-2-flash',
    activityAt: NOW - 60_000,
    durationMs: 552_000,
    interventions: 0,
    baselineOk: true,
    authorizationOk: true,
    budgetOk: true,
    ...overrides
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

function makeSnapshot(overrides: Partial<AutoEvolveCenterSnapshot> = {}): AutoEvolveCenterSnapshot {
  return { runs: [], items: [], policies: [], ...overrides }
}

const supply = {
  planAt: NOW - 30_000,
  authorized: 6,
  launchable: 0,
  waiting: 2,
  excluded: 4,
  reasons: [
    {
      code: 'acceptance_missing',
      count: 4,
      issues: [{ issue: 42, title: 'Improve retries', url: 'https://github.com/example/project/issues/42' }]
    },
    { code: 'dependency_unverified', count: 2, issues: [] }
  ]
}

const idleRun: AutoEvolveRun = {
  repo: 'id:repo-uuid',
  project: 'example/project',
  startsUsed: 0,
  maxStarts: 2,
  grantedAt: NOW - 60_000,
  deadlineAt: NOW + 60_000,
  paused: false,
  policyBlocked: true,
  availablePoolCount: 1,
  heldSlots: 0,
  planExpiresAt: NOW + 60_000,
  candidateSupply: supply
}

afterEach(cleanup)

describe('CenterOverview', () => {
  it('shows the dominant filters and issue links for an idle pool with no candidates', () => {
    const snapshot = makeSnapshot({ runs: [idleRun] })
    const onOpenView = vi.fn()
    render(<CenterOverview model={makeModel(snapshot)} snapshot={snapshot} onOpenView={onOpenView} />)

    expect(screen.getByTestId('auto-evolve-candidate-supply')).toBeInTheDocument()
    expect(screen.getByText('Missing acceptance criteria (4)')).toBeInTheDocument()
    expect(screen.getByText('Unverified dependencies (2)')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: '#42 Improve retries' })).toHaveAttribute(
      'href', supply.reasons[0].issues[0].url
    )
    fireEvent.click(screen.getByRole('button', { name: 'View candidates in Goals' }))
    expect(onOpenView).toHaveBeenCalledWith('goals', idleRun.repo)
  })

  const hiddenSupplyCases: [string, Partial<AutoEvolveRun>][] = [
    ['a launchable candidate', { candidateSupply: { ...supply, launchable: 1 } }],
    ['an eligible issue held by a different gate', { candidateSupply: { ...supply, authorized: 7 } }],
    ['an occupied slot', { heldSlots: 1 }],
    ['no available pool', { availablePoolCount: 0 }],
    ['a paused run', { paused: true }],
    ['expired authorization', { deadlineAt: NOW }],
    ['exhausted starts', { startsUsed: 2 }],
    ['a stale plan', { planExpiresAt: NOW - 1 }],
    ['an unobserved plan', { candidateSupply: undefined }]
  ]
  it.each(hiddenSupplyCases)('hides the candidate guidance for %s', (_case, overrides) => {
    const snapshot = makeSnapshot({ runs: [{ ...idleRun, ...overrides }] })
    render(<CenterOverview model={makeModel(snapshot)} snapshot={snapshot} onOpenView={vi.fn()} />)
    expect(screen.queryByTestId('auto-evolve-candidate-supply')).not.toBeInTheDocument()
  })

  it('shows recent runs with model, pool, duration and state even with no decisions', () => {
    const snapshot = makeSnapshot({
      items: [
        makeItem(),
        makeItem({
          id: 'item-2',
          issue: 307,
          title: 'Merged fix',
          state: 'Accepted',
          kind: 'notification',
          merged: true,
          activityAt: NOW - 3_600_000,
          agent: 'codex',
          modelId: 'gpt-5',
          poolId: 'pool-b',
          durationMs: 120_000
        })
      ],
      report: {
        generatedAt: NOW - 30_000,
        reports: [
          {
            repo: 'id:repo-uuid',
            project: 'example/project',
            markdown: '# Auto Evolve · 晨报\n- ok'
          }
        ]
      }
    })
    const onOpenStream = vi.fn()
    render(
      <CenterOverview model={makeModel(snapshot)} snapshot={snapshot} onOpenView={onOpenStream} />
    )

    expect(screen.getAllByText('Overview readability').length).toBeGreaterThan(0)
    expect(screen.getAllByText('Awaiting review').length).toBeGreaterThan(0)
    expect(screen.getByText('devin:swe-2-flash')).toBeInTheDocument()
    expect(screen.getByText('pool-a')).toBeInTheDocument()
    expect(screen.getByText('9m 12s')).toBeInTheDocument()
    expect(screen.getByText('Merged')).toBeInTheDocument()
    expect(screen.getByText(/晨报/)).toBeInTheDocument()
    // The project label replaces the raw repo id in run rows.
    expect(screen.getAllByText('example/project').length).toBeGreaterThan(0)
    expect(screen.queryByText('id:repo-uuid')).not.toBeInTheDocument()
  })

  it('shows a task-flow merged Failed attempt as Merged without the old failure reason', () => {
    const snapshot = makeSnapshot({
      items: [
        makeItem({
          id: 'tf-merged',
          issue: 605,
          title: 'Recovered fix',
          state: 'Failed',
          kind: 'notification',
          reason: 'attempt_failed',
          taskFlow: {
            state: 'merged',
            commit: 'abcdef123456',
            prUrl: 'https://github.com/acme/demo/pull/9'
          }
        })
      ]
    })
    render(<CenterOverview model={makeModel(snapshot)} snapshot={snapshot} onOpenView={vi.fn()} />)
    expect(screen.getAllByText('Merged').length).toBeGreaterThan(0)
    expect(screen.queryByText('Failed')).not.toBeInTheDocument()
    expect(screen.queryByText('attempt_failed')).not.toBeInTheDocument()
  })

  it('shows a pending task-flow state without the old failure colour or reason', () => {
    const snapshot = makeSnapshot({
      items: [
        makeItem({
          id: 'tf-pending',
          issue: 612,
          title: 'Recovering fix',
          state: 'Failed',
          kind: 'notification',
          reason: 'attempt_failed',
          taskFlow: { state: 'pending_reverify', reason: 'head_changed', targetBranch: 'main' }
        })
      ]
    })
    const { container } = render(
      <CenterOverview model={makeModel(snapshot)} snapshot={snapshot} onOpenView={vi.fn()} />
    )
    expect(screen.getByText('Pending re-verification')).toBeInTheDocument()
    expect(screen.getByText('Head changed since review')).toBeInTheDocument()
    expect(screen.queryByText('Failed')).not.toBeInTheDocument()
    expect(screen.queryByText('attempt_failed')).not.toBeInTheDocument()
    expect(container.querySelectorAll('.ae-pill--danger').length).toBe(0)
  })

  const review = makeItem()
  const decision = makeItem({
    id: 'decision-1',
    issue: 300,
    state: 'NeedsDecision',
    kind: 'decision',
    decision: makeDecision()
  })

  it.each([
    { items: [review], target: 'reviews', tone: 'info' },
    { items: [decision], target: 'decisions', tone: 'warning' },
    { items: [decision, review], target: 'reviews', tone: 'info' }
  ])(
    'matches the pending strip to $target for $items.length item(s)',
    ({ items, target, tone }) => {
      const snapshot = makeSnapshot({ items })
      const onOpenStream = vi.fn()
      const { container } = render(
        <CenterOverview
          model={makeModel(snapshot)}
          snapshot={snapshot}
          onOpenView={onOpenStream}
        />
      )
      const strip = container.querySelector('.ae-pending')
      expect(strip?.querySelector('.ae-pill')).toHaveClass(`ae-pill--${tone}`)
      expect(strip?.classList.contains('ae-pending--decision')).toBe(target === 'decisions')
      for (const item of items) {
        const row = screen
          .getAllByText(`#${item.issue}`)
          .find((el) => el.closest('li'))
          ?.closest('li')
        expect(row).toHaveClass(item.kind === 'review' ? 'ae-row--pending' : 'ae-row--decision')
      }
      fireEvent.click(screen.getByRole('button', { name: 'Open pending' }))
      expect(onOpenStream).toHaveBeenCalledWith(target)
    }
  )

  it('counts only live attention items — expired decisions stay out of "needs you"', () => {
    const expiredDecision = makeItem({
      id: 'decision-expired',
      issue: 301,
      state: 'NeedsDecision',
      kind: 'decision',
      decision: makeDecision({ key: 'expired-key', validUntil: NOW - 1_000 })
    })
    const snapshot = makeSnapshot({ items: [expiredDecision, decision, review] })
    render(
      <CenterOverview model={makeModel(snapshot)} snapshot={snapshot} onOpenView={vi.fn()} />
    )
    // One live decision group + one review = 2; the expired group is counted
    // separately by attention and must not inflate the strip.
    expect(screen.getByText('2 need you')).toBeInTheDocument()
  })

  it('collapses to a quiet note and still lists history when nothing is pending', () => {
    const snapshot = makeSnapshot({
      items: [
        makeItem({ kind: 'notification', state: 'NeedsDecision', reason: 'decision_expired' })
      ]
    })
    render(
      <CenterOverview model={makeModel(snapshot)} snapshot={snapshot} onOpenView={vi.fn()} />
    )
    expect(screen.getByText(/No pending decisions or reviews/)).toBeInTheDocument()
    expect(screen.getByRole('listitem')).not.toHaveClass('ae-row--decision')
  })

  it('shows a runtime rebind banner with explicit confirmation on restart config_mismatch', async () => {
    const snapshot = makeSnapshot({
      stops: [
        {
          repo: 'id:repo-1',
          project: 'acme/orca',
          code: 'config_mismatch',
          scope: 'global',
          target: '',
          reason: 'runtime differs from authorization',
          rebindable: true
        }
      ]
    })
    const model = makeModel(snapshot)
    render(<CenterOverview model={model} snapshot={snapshot} onOpenView={vi.fn()} />)

    expect(
      screen.getByText('Orca restarted — rebind active authorization to the current runtime')
    ).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Rebind current runtime' }))
    expect(model.rebindRuntime).not.toHaveBeenCalled()

    // Editing reason, cancelling, and reopening resets the default reason.
    fireEvent.change(screen.getByLabelText('Rebind reason'), { target: { value: 'Draft note' } })
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    fireEvent.click(screen.getByRole('button', { name: 'Rebind current runtime' }))
    expect(screen.getByLabelText('Rebind reason')).toHaveValue(
      'Orca restarted; rebind active authorization to current runtime'
    )

    fireEvent.click(screen.getByRole('button', { name: 'Confirm rebind' }))
    expect(model.rebindRuntime).toHaveBeenCalledWith(
      'id:repo-1',
      'Orca restarted; rebind active authorization to current runtime'
    )
  })

  function makeRun(overrides = {}) {
    return {
      repo: 'id:repo-1',
      project: 'acme/orca',
      startsUsed: 5,
      maxStarts: 5,
      deadlineAt: NOW + 3_600_000,
      paused: false,
      ...overrides
    }
  }

  // Both entries share the same banner; the page suppresses the strip copy
  // while the overview is visible, so each is exercised on its own.
  function renderRenewEntry(
    entry: 'overview' | 'run-strip',
    model: AutoEvolveCenterModel,
    snapshot: AutoEvolveCenterSnapshot
  ) {
    return entry === 'overview'
      ? render(<CenterOverview model={model} snapshot={snapshot} onOpenView={vi.fn()} />)
      : render(<AutoEvolveRunStrip model={model} />)
  }

  it.each(['overview', 'run-strip'] as const)(
    'renews an exhausted authorization only after explicit confirmation (%s)',
    async (entry) => {
      const snapshot = makeSnapshot({ runs: [makeRun()] })
      const model = makeModel(snapshot)
      renderRenewEntry(entry, model, snapshot)

      expect(
        screen.getByText('Start limit reached — confirm renewal to continue automatic processing.')
      ).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Renew authorization' }))
      expect(model.renewAuthorization).not.toHaveBeenCalled()
      expect(screen.getByText(/maxStarts 5/)).toBeInTheDocument()

      fireEvent.click(screen.getByRole('button', { name: 'Confirm renewal' }))
      expect(model.renewAuthorization).toHaveBeenCalledWith('id:repo-1', {
        maxStarts: 5,
        durationHours: 12
      })
    }
  )

  it.each(['overview', 'run-strip'] as const)(
    'renews an expired authorization and hides the banner while running (%s)',
    async (entry) => {
      const expired = makeSnapshot({
        runs: [makeRun({ startsUsed: 2, deadlineAt: NOW - 1 })]
      })
      const model = makeModel(expired)
      const { unmount } = renderRenewEntry(entry, model, expired)
      expect(
        screen.getByText('Authorization expired — confirm renewal to resume automatic processing.')
      ).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Renew authorization' }))
      fireEvent.click(screen.getByRole('button', { name: 'Confirm renewal' }))
      expect(model.renewAuthorization).toHaveBeenCalledWith('id:repo-1', {
        maxStarts: 5,
        durationHours: 12
      })
      unmount()

      const running = makeSnapshot({ runs: [makeRun({ startsUsed: 1 })] })
      renderRenewEntry(entry, makeModel(running), running)
      expect(screen.queryByRole('button', { name: 'Renew authorization' })).not.toBeInTheDocument()
      expect(screen.queryByTestId('authorization-renew-id:repo-1')).not.toBeInTheDocument()
    }
  )

  // Issue #404: a pool-level stop marks every run paused, which used to flip
  // centerRunState to 'paused' and hide the renewal entry entirely.
  it.each(['overview', 'run-strip'] as const)(
    'renews an exhausted authorization even while a pool stop pauses the run (%s)',
    async (entry) => {
      const snapshot = makeSnapshot({
        runs: [makeRun({ paused: true })],
        stops: [
          {
            repo: 'id:repo-1',
            project: 'acme/orca',
            code: 'pool_held',
            scope: 'pool',
            target: 'pool-a',
            reason: 'pool held'
          }
        ]
      })
      const model = makeModel(snapshot)
      renderRenewEntry(entry, model, snapshot)

      expect(
        screen.getByText('Start limit reached — confirm renewal to continue automatic processing.')
      ).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Renew authorization' }))
      fireEvent.click(screen.getByRole('button', { name: 'Confirm renewal' }))
      expect(model.renewAuthorization).toHaveBeenCalledWith('id:repo-1', {
        maxStarts: 5,
        durationHours: 12
      })
    }
  )

  it.each(['overview', 'run-strip'] as const)(
    'hides the renewal entry for a paused run that still has starts left (%s)',
    (entry) => {
      const snapshot = makeSnapshot({
        runs: [makeRun({ startsUsed: 2, paused: true })],
        stops: [
          {
            repo: 'id:repo-1',
            project: 'acme/orca',
            code: 'pool_held',
            scope: 'pool',
            target: 'pool-a',
            reason: 'pool held'
          }
        ]
      })
      renderRenewEntry(entry, makeModel(snapshot), snapshot)

      expect(screen.queryByRole('button', { name: 'Renew authorization' })).not.toBeInTheDocument()
      expect(screen.queryByTestId('authorization-renew-id:repo-1')).not.toBeInTheDocument()
    }
  )
})
