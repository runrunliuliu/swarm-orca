// @vitest-environment happy-dom

import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  AutoEvolveGoal,
  AutoEvolveGoalProposal,
  AutoEvolveGoalsProject
} from '../../../../shared/auto-evolve-center-types'
import type { AutoEvolveCenterModel } from './use-auto-evolve-center'
import { GoalsProposalCard } from './GoalsProposalCard'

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
    draftGoals: [makeGoal(), makeGoal({ id: 'g9', title: 'Cover edge cases' })],
    changes: {
      archive: [{ id: 'g2', reason: 'no hits in 30d' }],
      add: [{ id: 'g9', reason: 'uncovered surface' }]
    },
    expectedImpact: {
      disclaimer: '由提案虚拟标注预览 · 生效后由下轮 collect judge 正式复核',
      topItems: [
        {
          issue: 338,
          title: 'Reduce supervisor polling cost',
          baselineRank: 3,
          goalRank: 1,
          headChange: 'promoted',
          primaryGoal: {
            id: 'g1',
            title: 'Improve launch reliability',
            priority: 'P0',
            deferred: false
          }
        }
      ]
    },
    trigger: { reasons: ['unmatched-growth'] },
    ...overrides
  }
}

function makeGoalsProject(version = 3): AutoEvolveGoalsProject {
  return {
    repo: 'id:repo-1',
    project: 'example/swarm-orca',
    status: 'active',
    error: null,
    current: {
      version,
      at: NOW,
      updatedBy: 'operator',
      authoritative: true,
      goals: [makeGoal()]
    },
    comparison: null,
    stats: null
  }
}

afterEach(cleanup)

describe('GoalsProposalCard', () => {
  it('renders the diff, preview and audit line, then decides with baseVersion', () => {
    const decideGoalProposal = vi.fn(async () => true)
    const model = makeModel({ decideGoalProposal })
    render(
      <GoalsProposalCard
        proposal={makeProposal()}
        repo="id:repo-1"
        project="example/swarm-orca"
        goalsProject={makeGoalsProject(3)}
        model={model}
      />
    )

    expect(screen.getByTestId('ae-goals-proposal-card')).toBeInTheDocument()
    expect(screen.getByText('Suggested archive')).toBeInTheDocument()
    expect(screen.getByText('Suggested add')).toBeInTheDocument()
    expect(screen.getByText('#338')).toBeInTheDocument()
    expect(screen.getByText(/optimistic lock base = goals\.v3/)).toBeInTheDocument()

    // Repo-level config: decide fires even though the model carries no run
    // state — pause/expiry never gates this action.
    fireEvent.click(screen.getByTestId('ae-proposal-accept'))
    expect(decideGoalProposal).toHaveBeenCalledWith('id:repo-1', 'prop-1', 3, 'authoritative')

    fireEvent.click(screen.getByTestId('ae-proposal-observe'))
    expect(decideGoalProposal).toHaveBeenLastCalledWith('id:repo-1', 'prop-1', 3, 'observe')

    fireEvent.click(screen.getByTestId('ae-proposal-dismiss'))
    expect(decideGoalProposal).toHaveBeenLastCalledWith('id:repo-1', 'prop-1', 3, 'dismiss')
  })

  it('hands the proposal to the Goals editor tweak action', () => {
    const onEditInGoals = vi.fn()
    const proposal = makeProposal()
    render(
      <GoalsProposalCard
        proposal={proposal}
        repo="id:repo-1"
        goalsProject={makeGoalsProject(3)}
        model={makeModel()}
        onEditInGoals={onEditInGoals}
      />
    )
    fireEvent.click(screen.getByTestId('ae-proposal-edit'))
    expect(onEditInGoals).toHaveBeenCalledWith(proposal)
  })

  it('disables decide and edit with a conflict hint when baseVersion is stale', () => {
    const decideGoalProposal = vi.fn(async () => true)
    const onEditInGoals = vi.fn()
    render(
      <GoalsProposalCard
        proposal={makeProposal({ baseVersion: 3 })}
        repo="id:repo-1"
        goalsProject={makeGoalsProject(4)}
        model={makeModel({ decideGoalProposal })}
        onEditInGoals={onEditInGoals}
      />
    )

    expect(screen.getByText(/Stale base goals\.v3/)).toBeInTheDocument()
    expect(screen.getByTestId('ae-proposal-accept')).toBeDisabled()
    expect(screen.getByTestId('ae-proposal-observe')).toBeDisabled()
    expect(screen.getByTestId('ae-proposal-dismiss')).toBeDisabled()
    expect(screen.getByTestId('ae-proposal-edit')).toBeDisabled()
    fireEvent.click(screen.getByTestId('ae-proposal-accept'))
    expect(decideGoalProposal).not.toHaveBeenCalled()
    expect(onEditInGoals).not.toHaveBeenCalled()
  })
})
