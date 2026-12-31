// @vitest-environment happy-dom

import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  AutoEvolveCenterSnapshot,
  AutoEvolveGoal,
  AutoEvolveGoalProposal,
  AutoEvolveGoalsProject
} from '../../../../shared/auto-evolve-center-types'
import type { AutoEvolveCenterModel } from './use-auto-evolve-center'
import { GoalsView } from './GoalsView'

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

function makeGoal(overrides: Partial<AutoEvolveGoal> = {}): AutoEvolveGoal {
  return {
    id: 'g1',
    title: 'Improve launch reliability',
    priority: 'P0',
    match: { labels: ['startup'], keywords: ['reliability'] },
    metrics: ['failure rate'],
    deferred: false,
    reason: null,
    ...overrides
  }
}

function makeProject(overrides: Partial<AutoEvolveGoalsProject> = {}): AutoEvolveGoalsProject {
  const goals = [makeGoal()]
  return {
    repo: 'id:repo-1',
    project: 'example/swarm-orca',
    status: 'active',
    error: null,
    current: { version: 3, at: NOW, updatedBy: 'operator', authoritative: true, goals },
    comparison: {
      status: 'active',
      version: 3,
      at: NOW,
      updatedBy: 'operator',
      authoritative: true,
      error: null,
      goals,
      counts: {
        goals: 1,
        deferred: 0,
        admitted: 2,
        matchedAdmitted: 1,
        deferredHits: 0,
        headChanged: 1,
        notAdmitted: 1
      },
      ranking: [
        {
          issue: 338,
          title: 'Reduce supervisor polling cost',
          admitted: true,
          baselineRank: 3,
          goalRank: 1,
          headChange: 'promoted',
          goalVersion: 3,
          matchedGoals: [
            {
              id: 'g1',
              title: 'Improve launch reliability',
              priority: 'P0',
              deferred: false,
              via: ['agent:serves the launch goal'],
              judgementVersion: 3
            }
          ],
          primaryGoal: {
            id: 'g1',
            title: 'Improve launch reliability',
            priority: 'P0',
            deferred: false
          },
          deferred: false,
          deferredReason: null,
          rankReason: 'unblocks the epic batch',
          reasons: []
        },
        {
          issue: 312,
          title: 'Migrate SSH daemon auth',
          state: 'excluded',
          admitted: false,
          baselineRank: null,
          goalRank: null,
          headChange: null,
          goalVersion: 3,
          matchedGoals: [],
          primaryGoal: null,
          deferred: false,
          deferredReason: null,
          reasons: ['unauthorized']
        }
      ],
      rankingSource: 'agent',
      rankingReason: null,
      snapshotPath: 'snapshot-2026-01-01.json',
      snapshotAt: NOW,
      planStatus: 'ok'
    },
    stats: null,
    ...overrides
  }
}

function makeSnapshot(goals: AutoEvolveGoalsProject[]): AutoEvolveCenterSnapshot {
  return { runs: [], items: [], policies: [], goals }
}

function makeProposal(
  overrides: Partial<AutoEvolveGoalProposal> = {}
): AutoEvolveGoalProposal {
  return {
    id: 'prop-1',
    repo: 'id:repo-1',
    status: 'pending',
    baseVersion: 3,
    targetVersion: 4,
    createdAt: NOW - 60_000,
    summary: 'Archive stale goal, add coverage goal',
    draftGoals: [makeGoal({ id: 'g7', title: 'Draft coverage goal' })],
    changes: { add: [{ id: 'g7', reason: 'uncovered surface' }] },
    ...overrides
  }
}

afterEach(cleanup)

describe('GoalsView', () => {
  it('renders goals, the baseline-vs-goal ranking and not-admitted rows', () => {
    const project = makeProject()
    render(<GoalsView model={makeModel()} snapshot={makeSnapshot([project])} />)

    expect(screen.getByText('Improve launch reliability')).toBeInTheDocument()
    expect(screen.getByText('#338')).toBeInTheDocument()
    expect(screen.getByText('#312')).toBeInTheDocument()
    expect(screen.queryByText(/baseline ranking applies/i)).not.toBeInTheDocument()
    // The excluded candidate keeps its reason and never gets a goal rank.
    expect(screen.getAllByText(/unauthorized/).length).toBeGreaterThan(0)
  })

  it('preselects the project the sidebar deep-link asked for', () => {
    const other = makeProject({ repo: 'id:repo-2', project: 'example/other' })
    const focused = makeProject()
    render(
      <GoalsView
        model={makeModel()}
        snapshot={makeSnapshot([other, focused])}
        focusRepoId="repo-1"
      />
    )
    const select = screen.getByLabelText('Project')
    expect(select).toHaveValue('id:repo-1')
  })

  it('shows the baseline-applies notice when goals are unconfigured', () => {
    const project = makeProject({
      status: 'unconfigured',
      current: null,
      comparison: {
        status: 'unconfigured',
        version: null,
        at: null,
        updatedBy: null,
        authoritative: false,
        error: null,
        goals: [],
        counts: {
          goals: 0,
          deferred: 0,
          admitted: 0,
          matchedAdmitted: 0,
          deferredHits: 0,
          headChanged: 0,
          notAdmitted: 0
        },
        ranking: null
      }
    })
    render(<GoalsView model={makeModel()} snapshot={makeSnapshot([project])} />)
    expect(screen.getByText(/baseline ranking applies/i)).toBeInTheDocument()
  })

  it('drops an in-progress draft when the project changes', () => {
    const first = makeProject()
    const second = makeProject({ repo: 'id:repo-2', project: 'example/other' })
    const model = makeModel()
    render(<GoalsView model={model} snapshot={makeSnapshot([first, second])} />)

    fireEvent.click(screen.getByRole('button', { name: /edit goals/i }))
    fireEvent.change(screen.getByLabelText('Project'), { target: { value: 'id:repo-2' } })
    expect(screen.queryByRole('button', { name: /save as/i })).not.toBeInTheDocument()
    expect(model.saveGoals).not.toHaveBeenCalled()
  })

  it('saves the edited draft as a new goals version for the selected repo', async () => {
    const project = makeProject()
    const model = makeModel()
    render(<GoalsView model={model} snapshot={makeSnapshot([project])} />)

    fireEvent.click(screen.getByRole('button', { name: /edit goals/i }))
    const save = screen.getByRole('button', { name: /save as goals\.v4/i })
    expect(save).toBeEnabled()
    fireEvent.click(save)

    // AE-G3/G4: the draft's authoritative switch is preserved by default and
    // is an explicit save input.
    expect(model.saveGoals).toHaveBeenCalledWith('id:repo-1', [
      expect.objectContaining({ id: 'g1', title: 'Improve launch reliability' })
    ], true)
  })

  it('marks the observe state and states the ranking does not drive launch', () => {
    const project = makeProject({
      current: {
        version: 3,
        at: NOW,
        updatedBy: 'operator',
        authoritative: false,
        goals: [makeGoal()]
      },
      comparison: {
        ...makeProject().comparison!,
        authoritative: false,
        rankingSource: 'agent'
      }
    })
    render(<GoalsView model={makeModel()} snapshot={makeSnapshot([project])} />)
    expect(screen.getByTestId('ae-goals-mode')).toHaveTextContent('Observe')
    expect(
      screen.getByText(/this ranking does not drive launch/i)
    ).toBeInTheDocument()
  })

  it('marks the authoritative state and shows the agent rank reason', () => {
    render(<GoalsView model={makeModel()} snapshot={makeSnapshot([makeProject()])} />)
    expect(screen.getByTestId('ae-goals-mode')).toHaveTextContent('Authoritative')
    expect(screen.getByText(/unblocks the epic batch/)).toBeInTheDocument()
    expect(screen.getByText(/agent:serves the launch goal/)).toBeInTheDocument()
    expect(screen.getByText(/判定 goals\.v3/)).toBeInTheDocument()
    expect(screen.getByText(/Agent ranking drives the launch pick/)).toBeInTheDocument()
  })

  it('surfaces the baseline_fallback degradation reason under authoritative', () => {
    const base = makeProject()
    const project = makeProject({
      comparison: {
        ...base.comparison!,
        rankingSource: 'baseline_fallback',
        rankingReason: 'UNKNOWN: timeout'
      }
    })
    render(<GoalsView model={makeModel()} snapshot={makeSnapshot([project])} />)
    expect(screen.getByTestId('ae-goals-mode')).toHaveTextContent(
      'Authoritative · fallback'
    )
    expect(
      screen.getByText(/Ranking degraded to the rule baseline this round \(judge timed out\)/)
    ).toBeInTheDocument()
    expect(screen.getByText(/fell back to the rule baseline: judge timed out/)).toBeInTheDocument()
  })

  it('treats a named pre-invocation baseline skip as degraded, not driving launch', () => {
    const base = makeProject()
    const project = makeProject({
      comparison: {
        ...base.comparison!,
        rankingSource: 'baseline',
        rankingReason: 'too_many_active_goals'
      }
    })
    render(<GoalsView model={makeModel()} snapshot={makeSnapshot([project])} />)
    expect(screen.getByTestId('ae-goals-mode')).toHaveTextContent(
      'Authoritative · fallback'
    )
    expect(
      screen.getByText(/Ranking degraded to the rule baseline this round \(too many active goals\)/)
    ).toBeInTheDocument()
    expect(
      screen.getByText(/fell back to the rule baseline: too many active goals/)
    ).toBeInTheDocument()
    expect(
      screen.queryByText(/Agent ranking drives the launch pick/)
    ).not.toBeInTheDocument()
  })

  it('does not flag a plain baseline source without a reason as degraded', () => {
    const base = makeProject()
    const project = makeProject({
      comparison: {
        ...base.comparison!,
        rankingSource: 'baseline',
        rankingReason: null
      }
    })
    render(<GoalsView model={makeModel()} snapshot={makeSnapshot([project])} />)
    expect(screen.getByTestId('ae-goals-mode')).toHaveTextContent('Authoritative')
    expect(
      screen.queryByText(/Ranking degraded to the rule baseline/)
    ).not.toBeInTheDocument()
    expect(
      screen.queryByText(/Agent ranking drives the launch pick/)
    ).not.toBeInTheDocument()
  })

  it('distinguishes invalid and unconfigured states', () => {
    const invalid = makeProject({
      status: 'invalid',
      error: 'goals_file_unreadable',
      current: null,
      comparison: {
        status: 'invalid',
        version: null,
        at: null,
        updatedBy: null,
        authoritative: false,
        error: 'goals_file_unreadable',
        goals: [],
        counts: {
          goals: 0,
          deferred: 0,
          admitted: 0,
          matchedAdmitted: 0,
          deferredHits: 0,
          headChanged: 0,
          notAdmitted: 0
        },
        ranking: null
      }
    })
    const { unmount } = render(
      <GoalsView model={makeModel()} snapshot={makeSnapshot([invalid])} />
    )
    expect(screen.getByTestId('ae-goals-mode')).toHaveTextContent('Invalid')
    expect(screen.getByText(/failed to parse/)).toBeInTheDocument()
    unmount()

    const unconfigured = makeProject({
      status: 'unconfigured',
      current: null,
      comparison: {
        ...makeProject().comparison!,
        status: 'unconfigured',
        version: null,
        goals: [],
        ranking: null
      }
    })
    render(<GoalsView model={makeModel()} snapshot={makeSnapshot([unconfigured])} />)
    expect(screen.getByTestId('ae-goals-mode')).toHaveTextContent('Not configured')
    expect(screen.getByText(/baseline ranking applies/i)).toBeInTheDocument()
  })

  it('lets the operator flip the authoritative switch before saving', async () => {
    const project = makeProject({
      current: {
        version: 3,
        at: NOW,
        updatedBy: 'operator',
        authoritative: false,
        goals: [makeGoal()]
      },
      comparison: { ...makeProject().comparison!, authoritative: false }
    })
    const model = makeModel()
    render(<GoalsView model={model} snapshot={makeSnapshot([project])} />)

    fireEvent.click(screen.getByRole('button', { name: /edit goals/i }))
    const toggle = screen.getByRole('checkbox', { name: /authoritative/i })
    expect(toggle).not.toBeChecked()
    fireEvent.click(toggle)
    fireEvent.click(screen.getByRole('button', { name: /save as goals\.v4/i }))

    expect(model.saveGoals).toHaveBeenCalledWith(
      'id:repo-1',
      [expect.objectContaining({ id: 'g1' })],
      true
    )
  })

  it('shows the pending-proposal banner instead of the pending-judge strip', () => {
    const project = makeProject()
    const snapshot: AutoEvolveCenterSnapshot = {
      ...makeSnapshot([project]),
      goalProposals: [
        {
          repo: 'id:repo-1',
          project: 'example/swarm-orca',
          pending: makeProposal(),
          history: []
        }
      ]
    }
    render(<GoalsView model={makeModel()} snapshot={snapshot} />)
    expect(screen.getByTestId('ae-goals-proposal-banner')).toBeInTheDocument()
    expect(screen.queryByTestId('ae-goals-pending-judge')).not.toBeInTheDocument()
  })

  it('shows the pending-judge strip with the adopted proposal preview rows', () => {
    const project = makeProject()
    const adopted = makeProposal({
      status: 'decided',
      decisionMode: 'authoritative',
      decidedAt: NOW + 5_000,
      appliedVersion: 3,
      expectedImpact: {
        topItems: [
          {
            issue: 338,
            title: 'Reduce supervisor polling cost',
            baselineRank: 3,
            goalRank: 1,
            headChange: 'promoted'
          }
        ]
      }
    })
    const snapshot: AutoEvolveCenterSnapshot = {
      ...makeSnapshot([project]),
      goalProposals: [
        { repo: 'id:repo-1', project: 'example/swarm-orca', pending: null, history: [adopted] }
      ]
    }
    render(<GoalsView model={makeModel()} snapshot={snapshot} />)
    const bar = screen.getByTestId('ae-goals-pending-judge')
    expect(within(bar).getByText('#338')).toBeInTheDocument()
    expect(screen.queryByTestId('ae-goals-proposal-banner')).not.toBeInTheDocument()
  })

  it('ignores proposals applied to older goals versions for the judge strip', () => {
    const project = makeProject()
    const stale = makeProposal({
      status: 'decided',
      decisionMode: 'authoritative',
      decidedAt: NOW + 9_000,
      appliedVersion: 2
    })
    const snapshot: AutoEvolveCenterSnapshot = {
      ...makeSnapshot([project]),
      goalProposals: [
        { repo: 'id:repo-1', project: 'example/swarm-orca', pending: null, history: [stale] }
      ]
    }
    render(<GoalsView model={makeModel()} snapshot={snapshot} />)
    expect(screen.queryByTestId('ae-goals-pending-judge')).not.toBeInTheDocument()
  })

  it('prefills the editor from a proposal draft and decides with editedGoals', async () => {
    const project = makeProject()
    const proposal = makeProposal()
    const snapshot: AutoEvolveCenterSnapshot = {
      ...makeSnapshot([project]),
      goalProposals: [
        { repo: 'id:repo-1', project: 'example/swarm-orca', pending: proposal, history: [] }
      ]
    }
    const decideGoalProposal = vi.fn(async () => true)
    const consume = vi.fn()
    render(
      <GoalsView
        model={makeModel({ decideGoalProposal })}
        snapshot={snapshot}
        proposalDraft={{
          repo: 'id:repo-1',
          proposalId: 'prop-1',
          baseVersion: 3,
          goals: [makeGoal({ id: 'g7', title: 'Draft coverage goal' })]
        }}
        onConsumeProposalDraft={consume}
      />
    )

    expect(consume).toHaveBeenCalled()
    const save = screen.getByRole('button', { name: /apply proposal as goals\.v4/i })
    fireEvent.click(save)
    await vi.waitFor(() =>
      expect(decideGoalProposal).toHaveBeenCalledWith(
        'id:repo-1',
        'prop-1',
        3,
        'authoritative',
        [expect.objectContaining({ id: 'g7', title: 'Draft coverage goal' })]
      )
    )
  })

  it('saves the direction through goals-direction-save without touching goals versions', async () => {
    const project = makeProject()
    const snapshot: AutoEvolveCenterSnapshot = {
      ...makeSnapshot([project]),
      goalDirections: [
        {
          repo: 'id:repo-1',
          project: 'example/swarm-orca',
          docPaths: ['docs/direction.md'],
          summary: 'old summary',
          updatedAt: NOW,
          configured: true
        }
      ]
    }
    const saveGoalDirection = vi.fn(async () => true)
    const model = makeModel({ saveGoalDirection })
    render(<GoalsView model={model} snapshot={snapshot} />)

    fireEvent.click(screen.getByRole('button', { name: /edit direction/i }))
    fireEvent.change(screen.getByLabelText(/direction summary/i), {
      target: { value: 'new north star' }
    })
    fireEvent.click(screen.getByRole('button', { name: /save direction/i }))

    await vi.waitFor(() =>
      expect(saveGoalDirection).toHaveBeenCalledWith(
        'id:repo-1',
        ['docs/direction.md'],
        'new north star'
      )
    )
    expect(model.saveGoals).not.toHaveBeenCalled()
  })

  it('triggers a manual re-evaluation and disables the button while running', async () => {
    const project = makeProject()
    const evaluateGoals = vi.fn(async () => true)
    const model = makeModel({ evaluateGoals })
    const snapshot: AutoEvolveCenterSnapshot = {
      ...makeSnapshot([project]),
      goalProposals: [
        {
          repo: 'id:repo-1',
          project: 'example/swarm-orca',
          pending: null,
          history: [],
          evaluate: { running: false, lastResult: null, lastError: null }
        }
      ]
    }
    render(<GoalsView model={model} snapshot={snapshot} />)

    const button = screen.getByTestId('ae-goals-evaluate')
    expect(button).toBeEnabled()
    fireEvent.click(button)
    expect(evaluateGoals).toHaveBeenCalledWith('id:repo-1')
  })

  it('disables re-evaluation while the backend reports a run in flight', () => {
    const project = makeProject()
    const evaluateGoals = vi.fn(async () => true)
    const model = makeModel({ evaluateGoals })
    const snapshot: AutoEvolveCenterSnapshot = {
      ...makeSnapshot([project]),
      goalProposals: [
        {
          repo: 'id:repo-1',
          project: 'example/swarm-orca',
          pending: null,
          history: [],
          evaluate: { running: true, lastRunAt: NOW, lastResult: null }
        }
      ]
    }
    render(<GoalsView model={model} snapshot={snapshot} />)

    const button = screen.getByTestId('ae-goals-evaluate')
    expect(button).toBeDisabled()
    fireEvent.click(button)
    expect(evaluateGoals).not.toHaveBeenCalled()
  })

  it('surfaces the last evaluation result next to the button', () => {
    const project = makeProject()
    const snapshot: AutoEvolveCenterSnapshot = {
      ...makeSnapshot([project]),
      goalProposals: [
        {
          repo: 'id:repo-1',
          project: 'example/swarm-orca',
          pending: null,
          history: [],
          evaluate: {
            running: false,
            lastResult: 'error',
            lastError: 'planner_agent_timeout'
          }
        }
      ]
    }
    render(
      <GoalsView
        model={makeModel({ evaluateGoals: vi.fn(async () => true) })}
        snapshot={snapshot}
      />
    )
    expect(screen.getByTestId('ae-goals-evaluate-note')).toHaveTextContent(
      'Last evaluation failed: planner_agent_timeout'
    )
  })

  it('shows a visible running note while evaluation is in flight', () => {
    const project = makeProject()
    const snapshot: AutoEvolveCenterSnapshot = {
      ...makeSnapshot([project]),
      goalProposals: [
        {
          repo: 'id:repo-1',
          project: 'example/swarm-orca',
          pending: null,
          history: [],
          evaluate: { running: true, lastRunAt: NOW, lastResult: null }
        }
      ]
    }
    render(
      <GoalsView
        model={makeModel({ evaluateGoals: vi.fn(async () => true) })}
        snapshot={snapshot}
      />
    )
    expect(screen.getByTestId('ae-goals-evaluate-note')).toHaveTextContent(
      'Planner is running'
    )
  })

  it('renders an old snapshot without ranking fields', () => {
    const base = makeProject()
    const legacyRow = { ...base.comparison!.ranking![0] }
    delete (legacyRow as Record<string, unknown>).rankReason
    const project = makeProject({
      comparison: {
        ...base.comparison!,
        rankingSource: undefined,
        rankingReason: undefined,
        ranking: [legacyRow]
      }
    })
    render(<GoalsView model={makeModel()} snapshot={makeSnapshot([project])} />)
    expect(screen.getByText('#338')).toBeInTheDocument()
    expect(screen.getByTestId('ae-goals-mode')).toHaveTextContent('Authoritative')
  })
})
