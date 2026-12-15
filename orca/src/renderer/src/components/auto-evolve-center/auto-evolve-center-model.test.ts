import { describe, expect, it } from 'vitest'
import type {
  AutoEvolveCenterSnapshot,
  AutoEvolveDecision,
  AutoEvolveItem,
  AutoEvolvePolicy,
  AutoEvolveRun
} from '../../../../shared/auto-evolve-center-types'
import {
  activePolicies,
  decisionGroupActionable,
  deniedChoices,
  eligibleRuns,
  formatCenterRemaining,
  groupDecisionItems,
  itemReady,
  partitionCenterItems,
  policyPreview,
  runSummary,
  scopeAvailability
} from './auto-evolve-center-model'
import { streamForTab } from './auto-evolve-center-tabs'

const NOW = 1_000_000

function makeRun(overrides: Partial<AutoEvolveRun> = {}): AutoEvolveRun {
  return {
    repo: 'repo-a',
    startsUsed: 1,
    maxStarts: 10,
    deadlineAt: NOW + 3_600_000,
    paused: false,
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

function makePolicy(overrides: Partial<AutoEvolvePolicy> = {}): AutoEvolvePolicy {
  return {
    id: 'pol-1',
    version: 1,
    at: NOW - 1000,
    ids: ['item-1'],
    key: 'key-1',
    question: 'Pick a lane?',
    scope: 'project',
    choice: 'safe',
    grants: [],
    projects: ['repo-a'],
    expiresAt: NOW + 60_000,
    revoked: false,
    ...overrides
  }
}

function makeSnapshot(overrides: Partial<AutoEvolveCenterSnapshot> = {}): AutoEvolveCenterSnapshot {
  return { runs: [], items: [], policies: [], ...overrides }
}

describe('partitionCenterItems / groupDecisionItems', () => {
  it('aggregates decision items sharing a decision.key into one group', () => {
    const snapshot = makeSnapshot({
      items: [
        makeItem({ id: 'a', decision: makeDecision({ key: 'k1' }) }),
        makeItem({ id: 'b', repo: 'repo-b', decision: makeDecision({ key: 'k1' }) }),
        makeItem({ id: 'c', decision: makeDecision({ key: 'k2', question: 'Other?' }) }),
        makeItem({ id: 'r', kind: 'review', decision: undefined }),
        makeItem({ id: 'n', kind: 'notification', decision: undefined })
      ]
    })
    const streams = partitionCenterItems(snapshot)
    expect(streams.decisionGroups).toHaveLength(2)
    const group = streams.decisionGroups.find((g) => g.key === 'k1')
    expect(group?.items.map((i) => i.id).sort()).toEqual(['a', 'b'])
    expect(group?.repos).toEqual(['repo-a', 'repo-b'])
    expect(streams.reviews.map((i) => i.id)).toEqual(['r'])
    expect(streams.notifications.map((i) => i.id)).toEqual(['n'])
  })

  it('orders groups by earliest member validity and counts ready items', () => {
    const snapshot = makeSnapshot({
      items: [
        makeItem({
          id: 'late',
          decision: makeDecision({ key: 'k-late', validUntil: NOW + 120_000 })
        }),
        makeItem({
          id: 'early-1',
          decision: makeDecision({ key: 'k-early', validUntil: NOW + 30_000 })
        }),
        makeItem({
          id: 'early-2',
          baselineOk: false,
          decision: makeDecision({ key: 'k-early', validUntil: NOW + 90_000 })
        })
      ]
    })
    const groups = groupDecisionItems(snapshot.items)
    expect(groups.map((g) => g.key)).toEqual(['k-early', 'k-late'])
    const early = groups[0]
    // Group validity is the earliest member deadline, not the first seen.
    expect(early.validUntil).toBe(NOW + 30_000)
    expect(early.readyCount).toBe(1)
  })

  it('skips decision-kind items without a decision payload', () => {
    const groups = groupDecisionItems([makeItem({ decision: undefined })])
    expect(groups).toHaveLength(0)
  })
})

describe('fail-closed readiness', () => {
  it('itemReady requires all three recheck flags', () => {
    expect(itemReady(makeItem())).toBe(true)
    expect(itemReady(makeItem({ baselineOk: false }))).toBe(false)
    expect(itemReady(makeItem({ authorizationOk: false }))).toBe(false)
    expect(itemReady(makeItem({ budgetOk: false }))).toBe(false)
  })

  it('a group is actionable only while unexpired with at least one ready item', () => {
    const group = groupDecisionItems([
      makeItem({ decision: makeDecision({ validUntil: NOW + 1000 }) }),
      makeItem({ id: 'i2', baselineOk: false, decision: makeDecision({ validUntil: NOW + 1000 }) })
    ])[0]
    expect(decisionGroupActionable(group, NOW)).toBe(true)
    expect(decisionGroupActionable(group, NOW + 1000)).toBe(false)
    const stale = groupDecisionItems([
      makeItem({ baselineOk: false, authorizationOk: false, budgetOk: false, decision: makeDecision() })
    ])[0]
    expect(decisionGroupActionable(stale, NOW)).toBe(false)
  })
})

describe('scopeAvailability / policyPreview', () => {
  const group = groupDecisionItems([
    makeItem({ repo: 'repo-a', decision: makeDecision() }),
    makeItem({ id: 'i2', repo: 'repo-b', decision: makeDecision() })
  ])[0]

  it('excludes paused and expired runs from eligibility', () => {
    const runs = [
      makeRun({ repo: 'repo-a' }),
      makeRun({ repo: 'repo-b', paused: true }),
      makeRun({ repo: 'repo-c', deadlineAt: NOW - 1 })
    ]
    expect(eligibleRuns(runs, NOW).map((r) => r.repo)).toEqual(['repo-a'])
  })

  it('project scope needs a single-repo group with a live run for that repo', () => {
    const single = groupDecisionItems([
      makeItem({ repo: 'repo-a', decision: makeDecision() })
    ])[0]
    const avail = scopeAvailability(single, [makeRun({ repo: 'repo-a' })], NOW)
    expect(avail.project.available).toBe(true)
    expect(avail.project.projects).toEqual(['repo-a'])
    // A multi-repo group cannot take a project-scoped policy.
    expect(scopeAvailability(group, [makeRun({ repo: 'repo-a' })], NOW).project.available).toBe(
      false
    )
    // No live authorization for the repo → project scope unavailable.
    expect(
      scopeAvailability(single, [makeRun({ repo: 'repo-z' })], NOW).project.available
    ).toBe(false)
    expect(scopeAvailability(single, [makeRun({ repo: 'repo-a', paused: true })], NOW).project
      .available).toBe(false)
  })

  it('all/deny need at least one eligible run and list eligible repos', () => {
    const avail = scopeAvailability(
      group,
      [makeRun({ repo: 'repo-b' }), makeRun({ repo: 'repo-a', paused: true })],
      NOW
    )
    expect(avail.all.available).toBe(true)
    expect(avail.all.projects).toEqual(['repo-b'])
    expect(avail.deny.projects).toEqual(['repo-b'])
    expect(scopeAvailability(group, [makeRun({ paused: true })], NOW).all.available).toBe(false)
    expect(scopeAvailability(group, [], NOW).deny.available).toBe(false)
  })

  it('once never writes a policy preview', () => {
    expect(policyPreview(group, 'once', [makeRun()], NOW)).toEqual({
      projects: [],
      expiresAt: null
    })
  })

  it('policy expiry is the earliest of decision validity and run deadlines', () => {
    const runs = [
      makeRun({ repo: 'repo-a', deadlineAt: NOW + 50_000 }),
      makeRun({ repo: 'repo-b', deadlineAt: NOW + 80_000 })
    ]
    const preview = policyPreview(group, 'all', runs, NOW)
    expect(preview.projects).toEqual(['repo-a', 'repo-b'])
    // group.validUntil = NOW + 60_000 (decision default), min(60s, 50s, 80s) = 50s
    expect(preview.expiresAt).toBe(NOW + 50_000)
  })

  it('project preview only covers the single in-scope repo', () => {
    const single = groupDecisionItems([
      makeItem({ repo: 'repo-a', decision: makeDecision({ validUntil: NOW + 200_000 }) })
    ])[0]
    const preview = policyPreview(
      single,
      'project',
      [makeRun({ repo: 'repo-a', deadlineAt: NOW + 70_000 }), makeRun({ repo: 'repo-b' })],
      NOW
    )
    expect(preview.projects).toEqual(['repo-a'])
    expect(preview.expiresAt).toBe(NOW + 70_000)
  })
})

describe('deniedChoices / activePolicies', () => {
  const group = groupDecisionItems([makeItem({ decision: makeDecision() })])[0]

  it('only live deny policies on the same key and overlapping projects deny a choice', () => {
    const denied = deniedChoices(
      group,
      [
        makePolicy({ id: 'd1', scope: 'deny', choice: 'fast' }),
        makePolicy({ id: 'd2', scope: 'deny', choice: 'safe', revoked: true }),
        makePolicy({ id: 'd3', scope: 'deny', choice: 'slow', expiresAt: NOW - 1 }),
        makePolicy({ id: 'd4', scope: 'project', choice: 'other' }),
        makePolicy({ id: 'd5', scope: 'deny', choice: 'other-key', key: 'k2' }),
        makePolicy({ id: 'd6', scope: 'deny', choice: 'other-repo', projects: ['repo-z'] })
      ],
      NOW
    )
    expect([...denied].sort()).toEqual(['fast'])
  })

  it('empty policy projects deny across all repos of the group', () => {
    const denied = deniedChoices(group, [makePolicy({ scope: 'deny', choice: 'fast', projects: [] })], NOW)
    expect(denied.has('fast')).toBe(true)
  })

  it('activePolicies splits revoked and expired entries out', () => {
    const { active, expired } = activePolicies(
      [
        makePolicy({ id: 'live' }),
        makePolicy({ id: 'old', expiresAt: NOW - 1 }),
        makePolicy({ id: 'rev', revoked: true, expiresAt: NOW - 1 })
      ],
      NOW
    )
    expect(active.map((p) => p.id)).toEqual(['live'])
    expect(expired.map((p) => p.id)).toEqual(['old'])
  })
})

describe('runSummary / formatting', () => {
  it('sums starts, reports earliest live deadline and pause counts', () => {
    const summary = runSummary(
      [
        makeRun({ startsUsed: 2, maxStarts: 5, deadlineAt: NOW + 100_000 }),
        makeRun({ repo: 'repo-b', startsUsed: 3, maxStarts: 5, deadlineAt: NOW + 40_000, paused: true }),
        makeRun({ repo: 'repo-c', deadlineAt: NOW - 1 })
      ],
      NOW
    )
    // used/max sum every reported run, including paused and expired ones.
    expect(summary.used).toBe(6)
    expect(summary.max).toBe(20)
    // repo-b paused and repo-c expired: only repo-a is live → its deadline.
    expect(summary.remainingMs).toBe(100_000)
    expect(summary.pausedCount).toBe(1)
    expect(summary.liveCount).toBe(1)
  })

  it('formatCenterRemaining rounds up to the next display unit', () => {
    expect(formatCenterRemaining(30_000)).toBe('30s')
    expect(formatCenterRemaining(90_000)).toBe('2m')
    expect(formatCenterRemaining(3_600_000)).toBe('1h')
    expect(formatCenterRemaining(3_900_000)).toBe('1h 5m')
    expect(formatCenterRemaining(90_000_000)).toBe('1d 1h')
  })
})

describe('streamForTab', () => {
  it('maps entry tabs onto center streams', () => {
    expect(streamForTab('tasks')).toBe('decisions')
    expect(streamForTab('decisions')).toBe('decisions')
    expect(streamForTab('reviews')).toBe('reviews')
    expect(streamForTab('evolve')).toBe('decisions')
  })
})
