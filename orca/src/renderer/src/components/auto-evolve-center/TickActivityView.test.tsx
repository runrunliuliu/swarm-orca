// @vitest-environment happy-dom

import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  AutoEvolveCenterSnapshot,
  AutoEvolveTickEvent,
  AutoEvolveTickLog
} from '../../../../shared/auto-evolve-center-types'
import type { AutoEvolveCenterModel } from './use-auto-evolve-center'
import { TickActivityView } from './TickActivityView'

const NOW = Date.now()

function makeModel(
  snapshot: AutoEvolveCenterSnapshot,
  tickLog: AutoEvolveTickLog | null = null
): AutoEvolveCenterModel {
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
    loadTickLog: vi.fn(async () => tickLog)
  }
}

afterEach(cleanup)

describe('TickActivityView', () => {
  it('shows admission reasons only on the no-launch tick that observed them', () => {
    const event: AutoEvolveTickEvent = {
      id: 'candidate-tick',
      repo: 'id:repo-1',
      at: NOW,
      mode: 'execute',
      action: 'no_launch',
      kind: 'tick',
      reason: 'no_candidate'
    }
    const snapshot: AutoEvolveCenterSnapshot = {
      runs: [],
      items: [],
      policies: [],
      ticks: [
        {
          ...event,
          candidateSupply: {
            planAt: NOW,
            authorized: 5,
            launchable: 0,
            waiting: 2,
            excluded: 3,
            reasons: [
              { code: 'acceptance_missing', count: 3, issues: [] },
              { code: 'dependency_unverified', count: 2, issues: [] }
            ]
          }
        },
        { ...event, id: 'legacy-tick', at: NOW - 60_000 },
        {
          ...event,
          id: 'pool-stop',
          poolId: 'pool-a',
          action: 'event',
          kind: 'additional-stop',
          reason: 'pool_held'
        }
      ]
    }
    render(<TickActivityView model={makeModel(snapshot)} snapshot={snapshot} />)

    expect(screen.getAllByTestId('tick-event-no_launch')[0]).toHaveTextContent(
      'Missing acceptance criteria (3) · Unverified dependencies (2)'
    )
    expect(screen.getAllByTestId('tick-event-no_launch')[1]).toHaveTextContent('No eligible issues')
    expect(screen.getAllByTestId('tick-event-no_launch')[1]).not.toHaveTextContent('acceptance')
    expect(screen.getByTestId('tick-event-event')).toHaveTextContent('pool stopped')
    expect(screen.queryByTestId('tick-event-paused')).not.toBeInTheDocument()
  })

  it('renders recent ticks, filters paused/failed, and expands JSON details', async () => {
    const snapshot: AutoEvolveCenterSnapshot = {
      runs: [],
      items: [],
      policies: [],
      ticks: [
        {
          id: 't1',
          repo: 'id:repo-1',
          project: 'example/project',
          at: NOW - 30_000,
          mode: 'execute',
          action: 'paused',
          kind: 'tick',
          reason: 'pool_cooldown',
          issue: 365,
          poolId: 'pool-a',
          reconcileSummary: '1 settled',
          detail: { action: 'paused', reason: 'pool_cooldown', planStatus: 'blocked' }
        },
        {
          id: 't2',
          repo: 'id:repo-1',
          project: 'example/project',
          at: NOW - 60_000,
          mode: 'execute',
          action: 'launched',
          kind: 'tick',
          reason: 'Running',
          issue: 364,
          poolId: 'pool-b',
          detail: { action: 'launched', issue: 364 }
        }
      ]
    }
    const tickLog: AutoEvolveTickLog = {
      configured: true,
      available: true,
      truncated: false,
      updatedAt: NOW - 10_000,
      error: null,
      entries: [
        {
          lineNumber: 1,
          raw: '{"mode":"execute","result":{"action":"paused","reason":"pool_cooldown"}}',
          parsed: { mode: 'execute', result: { action: 'paused', reason: 'pool_cooldown' } }
        }
      ]
    }
    const model = makeModel(snapshot, tickLog)
    render(<TickActivityView model={model} snapshot={snapshot} />)

    expect(screen.getByTestId('tick-event-paused')).toBeInTheDocument()
    expect(screen.getByTestId('tick-event-launched')).toBeInTheDocument()
    expect(screen.getByText('#365')).toBeInTheDocument()
    expect(screen.getByText('1 settled')).toBeInTheDocument()

    // Expand JSON detail on first tick
    fireEvent.click(screen.getAllByRole('button', { name: 'Details' })[0])
    expect(screen.getByText(/"planStatus": "blocked"/)).toBeInTheDocument()

    // Filter to blocked grades only (paused warns, launched is progress)
    fireEvent.click(screen.getByRole('button', { name: /Blocked/ }))
    expect(screen.getByTestId('tick-event-paused')).toBeInTheDocument()
    expect(screen.queryByTestId('tick-event-launched')).not.toBeInTheDocument()

    // Normal waits and progress are separate filters
    fireEvent.click(screen.getByRole('button', { name: /Launched & settled/ }))
    expect(screen.getByTestId('tick-event-launched')).toBeInTheDocument()
    expect(screen.queryByTestId('tick-event-paused')).not.toBeInTheDocument()

    // Tick log tail loads and formats JSON line on click
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'JSON' })).toBeInTheDocument()
    })
    fireEvent.click(screen.getByRole('button', { name: 'JSON' }))
    expect(screen.getByText(/"mode": "execute"/)).toBeInTheDocument()
  })

  it('requires explicit confirmation to resume an admitted pool stop and hides resume for non-admitted pools', async () => {
    const snapshot: AutoEvolveCenterSnapshot = {
      runs: [],
      items: [],
      policies: [],
      stops: [
        {
          repo: 'id:repo-1',
          project: 'example/project',
          scope: 'pool',
          target: 'pool-admitted',
          code: 'pool_cooldown',
          reason: 'cooldown active',
          triggeredAt: NOW - 120_000,
          poolAdmitted: true,
          poolObservedAt: NOW - 5_000
        },
        {
          repo: 'id:repo-1',
          project: 'example/project',
          scope: 'pool',
          target: 'pool-blocked',
          code: 'window_below_reserve',
          reason: '5h window low',
          triggeredAt: NOW - 120_000,
          poolAdmitted: false
        }
      ],
      ticks: []
    }
    const model = makeModel(snapshot, {
      configured: false,
      available: false,
      truncated: false,
      entries: []
    })
    render(
      <TickActivityView
        model={model}
        snapshot={snapshot}
        focusStop={{ repo: 'id:repo-1', poolId: 'pool-admitted' }}
      />
    )

    expect(screen.getByTestId('active-stop-pool-pool-admitted')).toHaveAttribute(
      'data-focused',
      'true'
    )
    expect(screen.getByTestId('active-stop-pool-pool-blocked')).not.toHaveAttribute('data-focused')

    // Only the admitted pool stop gets a Resume pool button
    const resumeButtons = screen.getAllByRole('button', { name: 'Resume pool' })
    expect(resumeButtons).toHaveLength(1)
    expect(model.resumePool).not.toHaveBeenCalled()

    // Clicking Resume pool opens confirmation rather than mutating immediately
    fireEvent.click(resumeButtons[0])
    expect(model.resumePool).not.toHaveBeenCalled()

    const reasonInput = screen.getByLabelText('Resume reason')
    fireEvent.change(reasonInput, { target: { value: 'Quota recovered after window reset' } })
    fireEvent.click(screen.getByRole('button', { name: 'Confirm resume' }))

    await waitFor(() => {
      expect(model.resumePool).toHaveBeenCalledWith(
        'id:repo-1',
        'pool-admitted',
        'Quota recovered after window reset'
      )
    })
  })

  it('focuses the admitted stop when one pool carries both guardrail and quota stops (#712)', () => {
    const snapshot: AutoEvolveCenterSnapshot = {
      runs: [],
      items: [],
      policies: [],
      stops: [
        {
          repo: 'id:repo-1',
          project: 'example/project',
          scope: 'pool',
          target: 'pool-mixed',
          code: 'consecutive_failures',
          reason: 'guardrail hold',
          triggeredAt: NOW - 180_000,
          poolAdmitted: false
        },
        {
          repo: 'id:repo-1',
          project: 'example/project',
          scope: 'pool',
          target: 'pool-mixed',
          code: 'pool_cooldown',
          reason: 'cooldown active',
          triggeredAt: NOW - 120_000,
          poolAdmitted: true,
          poolObservedAt: NOW - 5_000
        }
      ],
      ticks: []
    }
    const model = makeModel(snapshot, {
      configured: false,
      available: false,
      truncated: false,
      entries: []
    })
    render(
      <TickActivityView
        model={model}
        snapshot={snapshot}
        focusStop={{ repo: 'id:repo-1', poolId: 'pool-mixed' }}
      />
    )

    const cards = screen.getAllByTestId('active-stop-pool-pool-mixed')
    expect(cards).toHaveLength(2)
    const focused = cards.filter((card) => card.getAttribute('data-focused') === 'true')
    expect(focused).toHaveLength(1)
    expect(focused[0]).toHaveTextContent('Pool cooldown')
    expect(focused[0]).toHaveTextContent('cooldown active')
  })

  it('keeps the actionable admitted row when state dirs disagree on the same pool stop (#712)', async () => {
    const snapshot: AutoEvolveCenterSnapshot = {
      runs: [],
      items: [],
      policies: [],
      stops: [
        {
          repo: 'id:repo-1',
          project: 'example/project',
          scope: 'pool',
          target: 'pool-dupe',
          code: 'pool_cooldown',
          reason: 'stale observation',
          triggeredAt: NOW - 180_000,
          poolAdmitted: false
        },
        {
          repo: 'id:repo-1',
          project: 'example/project',
          scope: 'pool',
          target: 'pool-dupe',
          code: 'pool_cooldown',
          reason: 'cooldown active',
          triggeredAt: NOW - 120_000,
          poolAdmitted: true,
          poolObservedAt: NOW - 5_000
        }
      ],
      ticks: []
    }
    const model = makeModel(snapshot, {
      configured: false,
      available: false,
      truncated: false,
      entries: []
    })
    render(
      <TickActivityView
        model={model}
        snapshot={snapshot}
        focusStop={{ repo: 'id:repo-1', poolId: 'pool-dupe' }}
      />
    )

    const cards = screen.getAllByTestId('active-stop-pool-pool-dupe')
    expect(cards).toHaveLength(1)
    expect(cards[0]).toHaveAttribute('data-focused', 'true')
    expect(cards[0]).toHaveTextContent('cooldown active')

    fireEvent.click(screen.getByRole('button', { name: 'Resume pool' }))
    fireEvent.change(screen.getByLabelText('Resume reason'), {
      target: { value: 'Quota recovered' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Confirm resume' }))
    await waitFor(() => {
      expect(model.resumePool).toHaveBeenCalledWith('id:repo-1', 'pool-dupe', 'Quota recovered')
    })
  })

  it('keeps the resume confirmation open on failure and closes on cancel or success (#712)', async () => {
    const snapshot: AutoEvolveCenterSnapshot = {
      runs: [],
      items: [],
      policies: [],
      stops: [
        {
          repo: 'id:repo-1',
          project: 'example/project',
          scope: 'pool',
          target: 'pool-confirm',
          code: 'pool_held',
          reason: 'quota held',
          triggeredAt: NOW - 120_000,
          poolAdmitted: true,
          poolObservedAt: NOW - 5_000
        }
      ],
      ticks: []
    }
    const resumePool = vi.fn(async () => true)
    const model = makeModel(snapshot, {
      configured: false,
      available: false,
      truncated: false,
      entries: []
    })
    model.resumePool = resumePool
    render(<TickActivityView model={model} snapshot={snapshot} />)

    fireEvent.click(screen.getByRole('button', { name: 'Resume pool' }))
    expect(screen.getByLabelText('Resume reason')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByLabelText('Resume reason')).not.toBeInTheDocument()
    expect(resumePool).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Resume pool' }))
    fireEvent.change(screen.getByLabelText('Resume reason'), { target: { value: 'try again' } })
    resumePool.mockResolvedValueOnce(false)
    fireEvent.click(screen.getByRole('button', { name: 'Confirm resume' }))
    await waitFor(() => {
      expect(resumePool).toHaveBeenCalledWith('id:repo-1', 'pool-confirm', 'try again')
    })
    expect(screen.getByLabelText('Resume reason')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Confirm resume' }))
    await waitFor(() => {
      expect(screen.queryByLabelText('Resume reason')).not.toBeInTheDocument()
    })
    expect(resumePool).toHaveBeenCalledTimes(2)
  })

  it('offers Resume only on resumable global stops and confirms via resumeGlobal', async () => {
    const snapshot: AutoEvolveCenterSnapshot = {
      runs: [],
      items: [],
      policies: [],
      stops: [
        {
          repo: 'id:repo-1',
          project: 'example/project',
          scope: 'global',
          target: '',
          code: 'user_pause',
          reason: 'operator hold',
          triggeredAt: NOW - 60_000,
          resumable: true
        },
        {
          repo: 'id:repo-1',
          project: 'example/project',
          scope: 'global',
          target: 'auth',
          code: 'authorization_expired',
          reason: 'authorization expired',
          triggeredAt: NOW - 60_000
        }
      ],
      ticks: []
    }
    const model = makeModel(snapshot, {
      configured: false,
      available: false,
      truncated: false,
      entries: []
    })
    render(<TickActivityView model={model} snapshot={snapshot} />)

    // Only the resumable global stop gets a Resume button.
    const resumeButtons = screen.getAllByRole('button', { name: 'Resume' })
    expect(resumeButtons).toHaveLength(1)
    expect(model.resumeGlobal).not.toHaveBeenCalled()

    fireEvent.click(resumeButtons[0])
    expect(model.resumeGlobal).not.toHaveBeenCalled()

    fireEvent.change(screen.getByLabelText('Resume reason'), {
      target: { value: 'Hold cleared after review' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Confirm resume' }))

    await waitFor(() => {
      expect(model.resumeGlobal).toHaveBeenCalledWith('id:repo-1', '', 'Hold cleared after review')
    })
  })

  it('requires explicit confirmation before rebinding current runtime on restart stop', async () => {
    const snapshot: AutoEvolveCenterSnapshot = {
      runs: [],
      items: [],
      policies: [],
      stops: [
        {
          repo: 'id:repo-1',
          project: 'owner/repo',
          code: 'config_mismatch',
          scope: 'global',
          target: '',
          reason: 'runtime differs from authorization',
          triggeredAt: 1_700_000_000_000,
          rebindable: true
        }
      ],
      ticks: []
    }
    const model = makeModel(snapshot, {
      configured: false,
      available: false,
      truncated: false,
      entries: []
    })
    render(<TickActivityView model={model} snapshot={snapshot} />)

    expect(
      screen.getByText('Orca restarted — rebind active authorization to the current runtime')
    ).toBeInTheDocument()
    const rebindButton = screen.getByRole('button', { name: 'Rebind current runtime' })
    expect(model.rebindRuntime).not.toHaveBeenCalled()

    fireEvent.click(rebindButton)
    expect(model.rebindRuntime).not.toHaveBeenCalled()

    const reasonInput = screen.getByLabelText('Rebind reason')
    fireEvent.change(reasonInput, { target: { value: 'Client upgraded and restarted' } })
    fireEvent.click(screen.getByRole('button', { name: 'Confirm rebind' }))

    await waitFor(() => {
      expect(model.rebindRuntime).toHaveBeenCalledWith('id:repo-1', 'Client upgraded and restarted')
    })
  })

  it('shows the health banner with KPIs and grades no_launch by reason', () => {
    const snapshot: AutoEvolveCenterSnapshot = {
      runs: [
        {
          repo: 'id:repo-1',
          project: 'example/project',
          startsUsed: 1,
          maxStarts: 5,
          deadlineAt: NOW + 11 * 3_600_000,
          paused: false
        }
      ],
      items: [],
      policies: [],
      health: {
        generatedAt: NOW,
        projects: [
          {
            repo: 'id:repo-1',
            project: 'example/project',
            schedulerPresent: true,
            lastTickAt: NOW - 60_000,
            lastTickAction: 'no_launch',
            heldSlots: 1,
            activeClaims: 1,
            maxActive: 1,
            runtimeAligned: true,
            pools: { 'pool-a': { admitted: true, observedAt: NOW - 5_000 } },
            running: [],
            reconcileErrors: [],
            stops: 0,
            worktrees: { active: 2, total: 2, truncated: false, snapshotAt: NOW }
          }
        ],
        launch: { configured: true, allowedAgents: ['devin', 'codex'], startupAgent: 'devin' }
      },
      ticks: [
        {
          id: 't1',
          repo: 'id:repo-1',
          project: 'example/project',
          at: NOW - 60_000,
          mode: 'execute',
          action: 'no_launch',
          kind: 'tick',
          reason: 'concurrency_full',
          detail: {}
        },
        {
          id: 't2',
          repo: 'id:repo-1',
          project: 'example/project',
          at: NOW - 120_000,
          mode: 'execute',
          action: 'no_launch',
          kind: 'tick',
          reason: 'agent_not_authorized',
          detail: {}
        }
      ]
    }
    const model = makeModel(snapshot, {
      configured: false,
      available: false,
      truncated: false,
      entries: []
    })
    render(<TickActivityView model={model} snapshot={snapshot} />)

    expect(screen.getByTestId('auto-evolve-health-banner')).toBeInTheDocument()
    // concurrency_full is a normal wait; agent_not_authorized is abnormal → wait verdict
    expect(screen.getByText('Normal wait')).toBeInTheDocument()
    // slots KPI and pools KPI both read "1 / 1"
    expect(screen.getAllByText('1 / 1').length).toBeGreaterThan(0)
  })

  it('surfaces reconcile errors and requires confirmation for takeover', async () => {
    const snapshot: AutoEvolveCenterSnapshot = {
      runs: [],
      items: [],
      policies: [],
      health: {
        generatedAt: NOW,
        projects: [
          {
            repo: 'id:repo-1',
            project: 'example/project',
            schedulerPresent: true,
            lastTickAt: NOW - 60_000,
            heldSlots: 1,
            activeClaims: 1,
            maxActive: 1,
            runtimeAligned: false,
            running: [
              {
                attemptId: 'attempt-9',
                repo: 'id:repo-1',
                taskKey: 'task-9',
                issue: 392,
                state: 'Running',
                claim: 'held',
                lastReason: 'runtime_identity_mismatch'
              }
            ],
            reconcileErrors: [
              {
                attemptId: 'attempt-9',
                issue: 392,
                taskKey: 'task-9',
                error: 'runtime_identity_mismatch',
                lastAt: NOW - 60_000,
                rounds: 3
              }
            ],
            stops: 0
          }
        ]
      },
      ticks: [
        {
          id: 't1',
          repo: 'id:repo-1',
          project: 'example/project',
          at: NOW - 60_000,
          mode: 'execute',
          action: 'no_launch',
          kind: 'tick',
          reason: 'concurrency_full',
          detail: {
            reconciled: [{ attemptId: 'attempt-9', error: 'runtime_identity_mismatch' }]
          }
        }
      ]
    }
    const model = makeModel(snapshot, {
      configured: false,
      available: false,
      truncated: false,
      entries: []
    })
    render(<TickActivityView model={model} snapshot={snapshot} />)

    // Verdict escalates to action and the blocker card offers takeover
    expect(screen.getByText('Needs manual action')).toBeInTheDocument()
    const blocker = screen.getByTestId('tick-blocker-attempt-9')
    expect(blocker).toHaveTextContent('runtime_identity_mismatch')
    expect(screen.getByText(/reconcile error: attempt-9/)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Take over & release slot' }))
    expect(model.takeover).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Confirm takeover' }))
    await waitFor(() => {
      expect(model.takeover).toHaveBeenCalledWith('id:repo-1', 'attempt-9', {
        taskKey: 'task-9',
        process: 'unknown',
        reason: 'Cross-restart reconcile stuck; releasing the slot manually'
      })
    })
  })

  it('merges tick.log early exits into the graded timeline', async () => {
    const snapshot: AutoEvolveCenterSnapshot = {
      runs: [],
      items: [],
      policies: [],
      ticks: []
    }
    const tickLog: AutoEvolveTickLog = {
      configured: true,
      available: true,
      truncated: false,
      updatedAt: NOW - 5_000,
      error: null,
      entries: [
        {
          lineNumber: 7,
          raw: '{"rc":1,"error":"issue_query_failed"}',
          parsed: { rc: 1, error: 'issue_query_failed', finishedAt: NOW - 5_000 }
        },
        {
          lineNumber: 8,
          raw: '{"rc":0,"result":{"action":"no_launch","reason":"concurrency_full"}}',
          parsed: {
            rc: 0,
            result: { action: 'no_launch', reason: 'concurrency_full' },
            finishedAt: NOW - 4_000
          }
        }
      ]
    }
    const model = makeModel(snapshot, tickLog)
    render(<TickActivityView model={model} snapshot={snapshot} />)

    await waitFor(() => {
      expect(screen.getByTestId('tick-log-exit-7')).toBeInTheDocument()
    })
    // error text shows in both the merged timeline row and the log tail
    expect(screen.getAllByText(/issue_query_failed/).length).toBeGreaterThan(0)
    // rc=0 lines stay in the log tail only, not duplicated into the timeline
    expect(screen.queryByTestId('tick-log-exit-8')).not.toBeInTheDocument()
  })

  it('renders autonomous decision records distinguishing plan recommendation from launch, filters by project/time, and jumps to tick evidence', () => {
    const snapshot: AutoEvolveCenterSnapshot = {
      runs: [],
      items: [],
      policies: [],
      ticks: [
        {
          id: 'tick-101',
          repo: 'id:repo-1',
          project: 'acme/alpha',
          at: NOW - 10_000,
          mode: 'execute',
          action: 'launched',
          kind: 'tick',
          reason: 'launched',
          issue: 101,
          detail: { action: 'launched', issue: 101 }
        }
      ],
      decisionRecords: [
        {
          id: 'rec-plan-101',
          source: 'plan',
          at: NOW - 20_000,
          repo: 'id:repo-1',
          project: 'acme/alpha',
          issue: 101,
          title: 'Add metrics',
          action: 'plan_recommended',
          reasonCode: 'highest_priority_fifo_with_admitted_agent',
          summary: 'Plan recommended #101 (codex / pool-a)',
          evidenceRef: {
            kind: 'plan',
            id: 'digest-1',
            at: NOW - 20_000,
            snapshotName: 'snapshot-1.json',
            planStatus: 'ready'
          }
        },
        {
          id: 'rec-launch-101',
          source: 'scheduler',
          at: NOW - 10_000,
          repo: 'id:repo-1',
          project: 'acme/alpha',
          issue: 101,
          action: 'launched',
          reasonCode: 'launched',
          summary: 'pool pool-a',
          evidenceRef: {
            kind: 'tick',
            id: 'tick-101',
            at: NOW - 10_000,
            tickEventId: 'tick-101'
          }
        },
        {
          id: 'rec-legacy',
          source: 'plan',
          at: NOW - 3 * 24 * 60 * 60_000,
          repo: 'id:repo-2',
          project: 'acme/beta',
          issue: null,
          action: 'unknown',
          reasonCode: 'summary_only_unknown',
          summary: 'Summary counts only',
          evidenceRef: {
            kind: 'plan',
            id: 'snapshot-old.json',
            at: NOW - 3 * 24 * 60 * 60_000,
            snapshotName: 'snapshot-old.json'
          }
        }
      ]
    }
    const onOpenPlan = vi.fn()
    render(
      <TickActivityView model={makeModel(snapshot)} snapshot={snapshot} onOpenPlan={onOpenPlan} />
    )

    expect(screen.getByTestId('decision-record-plan_recommended')).toBeInTheDocument()
    expect(screen.getByTestId('decision-record-launched')).toBeInTheDocument()
    expect(screen.getByText('Unknown (summary only)')).toBeInTheDocument()

    // Jump to tick expands the linked tick JSON detail.
    fireEvent.click(screen.getByRole('button', { name: 'View tick' }))
    expect(screen.getByText(/"issue": 101/)).toBeInTheDocument()

    // View plan callback fires.
    fireEvent.click(screen.getAllByRole('button', { name: 'View plan' })[0])
    expect(onOpenPlan).toHaveBeenCalledWith('id:repo-1')

    // Filter by 1h excludes the 3-day-old legacy record.
    fireEvent.click(screen.getByRole('button', { name: '1h' }))
    expect(screen.queryByTestId('decision-record-unknown')).not.toBeInTheDocument()

    // Filter by project.
    fireEvent.click(
      within(screen.getByTestId('auto-evolve-decision-records')).getByRole('button', {
        name: 'All'
      })
    )
    fireEvent.change(screen.getByLabelText('Filter by project'), { target: { value: 'acme/beta' } })
    expect(screen.getByTestId('decision-record-unknown')).toBeInTheDocument()
    expect(screen.queryByTestId('decision-record-plan_recommended')).not.toBeInTheDocument()
  })
})
