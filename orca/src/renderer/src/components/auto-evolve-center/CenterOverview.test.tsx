// @vitest-environment happy-dom

import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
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

  it('lists pending items once in needs-you and keeps recent runs with model, pool, duration and state', () => {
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
    render(<CenterOverview model={makeModel(snapshot)} snapshot={snapshot} onOpenView={vi.fn()} />)

    // The pending review is listed once, in needs-you — never repeated below.
    const needsYou = screen.getByTestId('auto-evolve-needs-you')
    expect(within(needsYou).getByText('Overview readability')).toBeInTheDocument()
    expect(screen.getByTestId('needs-you-review')).toHaveClass('ae-row--pending')
    expect(screen.getAllByText('Overview readability')).toHaveLength(1)

    expect(screen.getByText('Merged fix')).toBeInTheDocument()
    expect(screen.getByText('codex:gpt-5')).toBeInTheDocument()
    expect(screen.getByText('pool-b')).toBeInTheDocument()
    expect(screen.getByText('2m')).toBeInTheDocument()
    expect(screen.getByText('Merged')).toBeInTheDocument()
    // The morning report stays collapsed until the bar is opened.
    expect(screen.queryByText(/晨报/)).not.toBeInTheDocument()
    fireEvent.click(screen.getByTestId('auto-evolve-report-bar'))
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

  it('lists a pending review in needs-you and opens its detail sheet in place', async () => {
    const snapshot = makeSnapshot({ items: [review] })
    render(<CenterOverview model={makeModel(snapshot)} snapshot={snapshot} onOpenView={vi.fn()} />)

    const row = screen.getByTestId('needs-you-review')
    expect(row).toHaveClass('ae-row--pending')
    expect(row.querySelector('.ae-pill')).toHaveClass('ae-pill--info')
    fireEvent.click(within(row).getByRole('button', { name: 'Review' }))
    expect(await screen.findByTestId('review-detail-sheet')).toBeInTheDocument()
  })

  it('lists a pending decision in needs-you and opens the decision sheet in place', async () => {
    const snapshot = makeSnapshot({ items: [decision] })
    render(<CenterOverview model={makeModel(snapshot)} snapshot={snapshot} onOpenView={vi.fn()} />)

    const row = screen.getByTestId('needs-you-decision')
    expect(row).toHaveClass('ae-row--decision')
    expect(row.querySelector('.ae-pill')).toHaveClass('ae-pill--warning')
    fireEvent.click(within(row).getByRole('button', { name: 'Decide' }))
    expect(await screen.findByTestId('decision-detail-sheet')).toBeInTheDocument()
  })

  it('links the needs-you counts to the reviews and decisions streams', () => {
    const snapshot = makeSnapshot({ items: [decision, review] })
    const onOpenView = vi.fn()
    render(
      <CenterOverview model={makeModel(snapshot)} snapshot={snapshot} onOpenView={onOpenView} />
    )

    expect(screen.getByTestId('needs-you-decision')).toBeInTheDocument()
    expect(screen.getByTestId('needs-you-review')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Reviews (1)' }))
    expect(onOpenView).toHaveBeenCalledWith('reviews')
    fireEvent.click(screen.getByRole('button', { name: 'Decisions (1)' }))
    expect(onOpenView).toHaveBeenCalledWith('decisions')
  })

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
    // One live decision group + one review = 2 rows; the expired group is
    // counted separately by attention and must not inflate the section.
    expect(screen.getAllByTestId('needs-you-decision')).toHaveLength(1)
    expect(screen.getAllByTestId('needs-you-review')).toHaveLength(1)
  })

  it('shows no needs-you section and still lists history when nothing is pending', () => {
    const snapshot = makeSnapshot({
      items: [
        makeItem({ kind: 'notification', state: 'NeedsDecision', reason: 'decision_expired' })
      ]
    })
    render(
      <CenterOverview model={makeModel(snapshot)} snapshot={snapshot} onOpenView={vi.fn()} />
    )
    expect(screen.queryByTestId('auto-evolve-needs-you')).not.toBeInTheDocument()
    expect(screen.getByRole('listitem')).toBeInTheDocument()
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

  it('partitions in-flight runs above recent history, filters by pill, shows PR links and expands failed reasons', () => {
    const snapshot = makeSnapshot({
      items: [
        makeItem({
          id: 'pending-review',
          issue: 753,
          title: 'Pending review stays in needs-you',
          state: 'ReadyForReview',
          kind: 'review'
        }),
        makeItem({
          id: 'run-740',
          issue: 740,
          title: 'Compute provider phase 1',
          state: 'Running',
          kind: 'notification',
          reason: 'Writing provider registry',
          agent: 'codex',
          modelId: 'gpt-5.4',
          poolId: 'standard_pool',
          activityAt: NOW - 30_000,
          durationMs: 14 * 60_000
        }),
        makeItem({
          id: 'val-747',
          issue: 747,
          title: 'GitHub PR adapter',
          state: 'Validating',
          kind: 'notification',
          reason: 'Running offline tests',
          agent: 'claude',
          modelId: 'sonnet-4.6',
          poolId: 'standard_pool',
          activityAt: NOW - 3 * 60_000,
          durationMs: 22 * 60_000
        }),
        makeItem({
          id: 'merged-717',
          issue: 717,
          title: 'Merge Train queue view',
          state: 'Accepted',
          kind: 'notification',
          merged: true,
          mergePrUrl: 'https://github.com/runrunliuliu/swarm-orca/pull/752',
          reason: 'Merged to main',
          agent: 'codex',
          modelId: 'gpt-5.4',
          poolId: 'standard_pool',
          activityAt: NOW - 60 * 60_000,
          durationMs: 28 * 60_000
        }),
        makeItem({
          id: 'failed-728',
          issue: 728,
          title: 'Manual Deliver dirty tree prompt',
          state: 'Failed',
          kind: 'notification',
          reason: 'Verification failed: vitest 2 snapshot mismatches',
          agent: 'devin',
          modelId: 'swe-2-flash',
          poolId: 'free_models',
          activityAt: NOW - 2 * 60 * 60_000,
          durationMs: 19 * 60_000
        })
      ]
    })

    render(<CenterOverview model={makeModel(snapshot)} snapshot={snapshot} onOpenView={vi.fn()} />)

    // In-flight group is rendered above recent history and pending review is excluded.
    const inFlightGroup = screen.getByTestId('overview-group-in-flight')
    const historyGroup = screen.getByTestId('overview-group-history')
    expect(inFlightGroup.compareDocumentPosition(historyGroup) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(within(inFlightGroup).getByText('In flight (2)')).toBeInTheDocument()
    expect(within(inFlightGroup).getByText('Compute provider phase 1')).toBeInTheDocument()
    expect(within(inFlightGroup).getByText('GitHub PR adapter')).toBeInTheDocument()
    expect(within(inFlightGroup).getByText('Elapsed 14m')).toBeInTheDocument()

    expect(within(historyGroup).getByText('Recent history (pending items hidden above)')).toBeInTheDocument()
    expect(within(historyGroup).getByText('Merge Train queue view')).toBeInTheDocument()
    expect(within(historyGroup).getByRole('link', { name: 'PR #752 ↗' })).toHaveAttribute(
      'href',
      'https://github.com/runrunliuliu/swarm-orca/pull/752'
    )
    expect(within(historyGroup).queryByText('Pending review stays in needs-you')).not.toBeInTheDocument()

    // Failed summary highlights in danger tone and expands on click.
    const failedSummaryBtn = within(historyGroup).getByRole('button', {
      name: 'Verification failed: vitest 2 snapshot mismatches'
    })
    expect(failedSummaryBtn).toHaveClass('text-destructive')
    expect(screen.queryByTestId('overview-row-expanded-reason')).not.toBeInTheDocument()
    fireEvent.click(failedSummaryBtn)
    expect(screen.getByTestId('overview-row-expanded-reason')).toHaveTextContent(
      'Verification failed: vitest 2 snapshot mismatches'
    )

    // Filter pills show exact counts and filter rows in place.
    expect(screen.getByTestId('overview-filter-all')).toHaveTextContent('All4')
    expect(screen.getByTestId('overview-filter-in_flight')).toHaveTextContent('In flight2')
    expect(screen.getByTestId('overview-filter-delivered')).toHaveTextContent('Delivered1')
    expect(screen.getByTestId('overview-filter-abnormal')).toHaveTextContent('Issues1')

    fireEvent.click(screen.getByTestId('overview-filter-in_flight'))
    expect(screen.getByTestId('overview-group-in-flight')).toBeInTheDocument()
    expect(screen.queryByTestId('overview-group-history')).not.toBeInTheDocument()

    fireEvent.click(screen.getByTestId('overview-filter-delivered'))
    expect(screen.queryByTestId('overview-group-in-flight')).not.toBeInTheDocument()
    expect(screen.getByText('Merge Train queue view')).toBeInTheDocument()
    expect(screen.queryByText('Manual Deliver dirty tree prompt')).not.toBeInTheDocument()

    fireEvent.click(screen.getByTestId('overview-filter-abnormal'))
    expect(screen.getByText('Manual Deliver dirty tree prompt')).toBeInTheDocument()
    expect(screen.queryByText('Merge Train queue view')).not.toBeInTheDocument()
  })

  it('renders morning report as safe Markdown without raw syntax or raw HTML execution', () => {
    const markdown = [
      '#### swarm-orca daily summary',
      '',
      '- Completed `AD9 (#717)` and **AD6 (#701)** with [PR #752](https://github.com/runrunliuliu/swarm-orca/pull/752).',
      '- Unsafe [click](javascript:alert(1)) stays inert.',
      '',
      '| Repo | Delivered | Failed |',
      '| --- | --- | --- |',
      '| swarm-orca | 4 | 1 |',
      '',
      '<script>window.__xss = 1</script><img src="x" onerror="window.__xss = 2" />'
    ].join('\n')

    const snapshot = makeSnapshot({
      report: {
        generatedAt: NOW - 18 * 60_000,
        reports: [{ repo: 'swarm-orca', project: 'swarm-orca', markdown }]
      }
    })

    render(<CenterOverview model={makeModel(snapshot)} snapshot={snapshot} onOpenView={vi.fn()} />)
    fireEvent.click(screen.getByTestId('auto-evolve-report-bar'))

    const reportEl = screen.getByTestId('auto-evolve-report-markdown')
    expect(within(reportEl).getByRole('heading', { level: 4, name: 'swarm-orca daily summary' })).toBeInTheDocument()
    expect(reportEl.querySelector('ul li code')).toHaveTextContent('AD9 (#717)')
    expect(reportEl.querySelector('ul li strong')).toHaveTextContent('AD6 (#701)')
    expect(within(reportEl).getByRole('link', { name: 'PR #752' })).toHaveAttribute(
      'href',
      'https://github.com/runrunliuliu/swarm-orca/pull/752'
    )
    // Unsafe javascript: protocol must never produce an anchor.
    expect(within(reportEl).queryByRole('link', { name: 'click' })).not.toBeInTheDocument()
    expect(within(reportEl).getByText('click')).toBeInTheDocument()

    // GFM table renders real table elements without raw pipe characters.
    expect(within(reportEl).getByRole('table')).toBeInTheDocument()
    expect(within(reportEl).getByRole('columnheader', { name: 'Delivered' })).toBeInTheDocument()
    expect(within(reportEl).getByRole('cell', { name: 'swarm-orca' })).toBeInTheDocument()
    expect(reportEl.textContent).not.toContain('####')
    expect(reportEl.textContent).not.toContain('| --- |')

    // Raw HTML tags are strictly stripped / never injected into the DOM.
    expect(reportEl.querySelector('script')).toBeNull()
    expect(reportEl.querySelector('img')).toBeNull()
  })
})
