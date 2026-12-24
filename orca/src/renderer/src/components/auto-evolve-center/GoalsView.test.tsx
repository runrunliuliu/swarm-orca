// @vitest-environment happy-dom

import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  AutoEvolveCenterSnapshot,
  AutoEvolveGoal,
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
    resumePool: vi.fn(async () => true),
    resumeGlobal: vi.fn(async () => true),
    rebindRuntime: vi.fn(async () => true),
    renewAuthorization: vi.fn(async () => true),
    takeover: vi.fn(async () => true),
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
              via: ['keyword:reliability']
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

    // AE-G3: the current version's authoritative switch is preserved.
    expect(model.saveGoals).toHaveBeenCalledWith('id:repo-1', [
      expect.objectContaining({ id: 'g1', title: 'Improve launch reliability' })
    ], true)
  })
})
