import { describe, expect, it } from 'vitest'
import type {
  AutoEvolveCenterSnapshot,
  AutoEvolveDecision,
  AutoEvolveGoalsDirection,
  AutoEvolveGoalsProposalEntry,
  AutoEvolveItem,
  AutoEvolveRun
} from '../../../../shared/auto-evolve-center-types'
import { centerAttention } from './auto-evolve-attention-model'
import { partitionCenterItems } from './auto-evolve-center-model'
import {
  AUTO_EVOLVE_ALL_PROJECTS,
  autoEvolveDeepLinkProjectSelection,
  autoEvolveProjectKey,
  autoEvolveProjectSummaries,
  filterAutoEvolveCenterSnapshot,
  initialAutoEvolveProjectSelection
} from './auto-evolve-project-filter'

const NOW = 1_800_000_000_000

function run(repo: string, project: string, overrides: Partial<AutoEvolveRun> = {}): AutoEvolveRun {
  return {
    repo,
    project,
    startsUsed: 1,
    maxStarts: 3,
    deadlineAt: NOW + 60_000,
    paused: false,
    ...overrides
  }
}

function decision(overrides: Partial<AutoEvolveDecision> = {}): AutoEvolveDecision {
  return {
    key: 'shared-key',
    question: 'Continue?',
    options: ['yes', 'no'],
    validUntil: NOW + 60_000,
    type: 'technical',
    impact: '',
    recommended: 'yes',
    comparison: {},
    consequence: '',
    evidence: '',
    rollback: '',
    reversibility: '',
    ...overrides
  }
}

function item(id: string, repo: string, project: string, overrides: Partial<AutoEvolveItem> = {}): AutoEvolveItem {
  return {
    id,
    repo,
    project,
    issue: 1,
    title: id,
    state: 'NeedsDecision',
    kind: 'decision',
    reason: 'needs choice',
    head: 'abc123',
    baselineOk: true,
    authorizationOk: true,
    budgetOk: true,
    decision: decision(),
    ...overrides
  }
}

function snapshot(overrides: Partial<AutoEvolveCenterSnapshot> = {}): AutoEvolveCenterSnapshot {
  return { runs: [], items: [], policies: [], ...overrides }
}

describe('auto-evolve project filter', () => {
  it('dedupes project identities across repo spellings and snapshot sections', () => {
    const projects = autoEvolveProjectSummaries(
      snapshot({
        runs: [run('id:repo-a', 'alpha/project')],
        items: [item('i1', 'repo-a', 'alpha/project', { kind: 'review', state: 'ReadyForReview', decision: undefined })],
        goals: [
          {
            repo: 'repo-a',
            project: 'alpha/project',
            status: 'active',
            current: null,
            comparison: null,
            stats: null
          }
        ],
        report: {
          generatedAt: NOW,
          reports: [{ repo: 'id:repo-a', project: 'alpha/project', markdown: '# report' }]
        }
      }),
      NOW
    )

    expect(projects).toHaveLength(1)
    expect(projects[0]).toMatchObject({
      key: 'repo-a',
      label: 'alpha/project',
      runCount: 1,
      reviewCount: 1,
      needsYou: 1
    })
  })

  it('converges runs, streams and attention on the selected project', () => {
    const full = snapshot({
      runs: [
        run('repo-a', 'alpha/project'),
        run('repo-b', 'beta/project', { paused: true })
      ],
      items: [
        item('a-decision', 'repo-a', 'alpha/project', { decision: decision({ key: 'a-only' }) }),
        item('b-review', 'repo-b', 'beta/project', {
          kind: 'review',
          state: 'ReadyForReview',
          decision: undefined
        })
      ],
      health: {
        generatedAt: NOW,
        launch: null,
        projects: [
          { repo: 'repo-a', project: 'alpha/project', schedulerPresent: true, heldSlots: 0, activeClaims: 0 },
          { repo: 'repo-b', project: 'beta/project', schedulerPresent: true, heldSlots: 0, activeClaims: 0 }
        ]
      }
    })
    const filtered = filterAutoEvolveCenterSnapshot(full, 'repo-a')

    expect(filtered.runs.map((entry) => entry.repo)).toEqual(['repo-a'])
    expect(filtered.items.map((entry) => entry.id)).toEqual(['a-decision'])
    expect(filtered.health?.projects.map((entry) => entry.repo)).toEqual(['repo-a'])
    expect(centerAttention(filtered, NOW).decisions).toHaveLength(1)
    expect(partitionCenterItems(filtered).reviews).toHaveLength(0)
    expect(partitionCenterItems(full).reviews).toHaveLength(1)
  })

  it('keeps every member of a cross-project decision group under one project filter', () => {
    const full = snapshot({
      runs: [run('repo-a', 'alpha/project'), run('repo-b', 'beta/project')],
      items: [
        item('a-task', 'repo-a', 'alpha/project', { decision: decision({ key: 'cross' }) }),
        item('b-task', 'repo-b', 'beta/project', { decision: decision({ key: 'cross' }) }),
        item('b-review', 'repo-b', 'beta/project', {
          kind: 'review',
          state: 'ReadyForReview',
          decision: undefined
        })
      ],
      policies: [
        {
          id: 'p1',
          at: NOW,
          ids: ['b-task'],
          key: 'cross',
          version: 1,
          question: 'q',
          choice: 'yes',
          scope: 'project',
          projects: ['repo-b'],
          grants: [],
          revoked: false,
          expiresAt: NOW + 60_000
        }
      ]
    })
    const filtered = filterAutoEvolveCenterSnapshot(full, 'repo-a')
    const groups = partitionCenterItems(filtered).decisionGroups

    expect(filtered.items.map((entry) => entry.id).sort()).toEqual(['a-task', 'b-task'])
    expect(groups).toHaveLength(1)
    expect(groups[0]?.repos.sort()).toEqual(['repo-a', 'repo-b'])
    expect(groups[0]?.items).toHaveLength(2)
    expect(filtered.policies).toHaveLength(0)
  })

  it('resolves deep links to the target project or all projects for cross-project groups', () => {
    const full = snapshot({
      items: [
        item('a-task', 'repo-a', 'alpha/project', { decision: decision({ key: 'single' }) }),
        item('b-task', 'repo-b', 'beta/project', { decision: decision({ key: 'cross' }) }),
        item('c-task', 'repo-c', 'gamma/project', { decision: decision({ key: 'cross' }) })
      ]
    })

    expect(
      autoEvolveDeepLinkProjectSelection(full, { decisionKey: 'single' })
    ).toBe('repo-a')
    expect(
      autoEvolveDeepLinkProjectSelection(full, { decisionKey: 'cross' })
    ).toBe(AUTO_EVOLVE_ALL_PROJECTS)
    expect(
      autoEvolveDeepLinkProjectSelection(full, { decisionKey: 'missing' })
    ).toBeNull()
    expect(
      autoEvolveDeepLinkProjectSelection(full, { goalsRepoId: 'id:repo-b' })
    ).toBe('repo-b')
    expect(initialAutoEvolveProjectSelection(full, { decisionKey: 'missing' })).toBe(
      AUTO_EVOLVE_ALL_PROJECTS
    )
    expect(autoEvolveProjectKey('id:repo-b')).toBe('repo-b')
  })

  it('filters goal proposals/directions per project and counts pending proposals (#770)', () => {
    const proposalEntry = (
      repo: string,
      project: string,
      pending: boolean
    ): AutoEvolveGoalsProposalEntry => ({
      repo,
      project,
      pending: pending
        ? { id: `prop-${repo}`, repo, status: 'pending', baseVersion: 1, targetVersion: 2 }
        : null,
      history: []
    })
    const direction = (repo: string, project: string): AutoEvolveGoalsDirection => ({
      repo,
      project,
      docPaths: ['docs/direction.md'],
      summary: 'ship it',
      updatedAt: NOW,
      configured: true
    })
    const full = snapshot({
      goalProposals: [
        proposalEntry('repo-a', 'alpha/project', true),
        proposalEntry('repo-b', 'beta/project', true),
        proposalEntry('repo-c', 'gamma/project', false)
      ],
      goalDirections: [direction('repo-a', 'alpha/project'), direction('repo-b', 'beta/project')]
    })

    const projects = autoEvolveProjectSummaries(full, NOW)
    expect(projects.find((p) => p.key === 'repo-a')).toMatchObject({
      goalProposalCount: 1,
      needsYou: 1
    })
    expect(projects.find((p) => p.key === 'repo-c')).toMatchObject({
      goalProposalCount: 0,
      needsYou: 0
    })

    const filtered = filterAutoEvolveCenterSnapshot(full, 'repo-a')
    expect(filtered.goalProposals?.map((entry) => entry.repo)).toEqual(['repo-a'])
    expect(filtered.goalDirections?.map((entry) => entry.repo)).toEqual(['repo-a'])
    expect(centerAttention(filtered, NOW).goalProposals.map((entry) => entry.repo)).toEqual([
      'repo-a'
    ])
  })
})
