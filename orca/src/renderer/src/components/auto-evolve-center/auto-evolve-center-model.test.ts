import { describe, expect, it } from 'vitest'
import type {
  AutoEvolveCenterSnapshot,
  AutoEvolveDecision,
  AutoEvolveItem,
  AutoEvolvePolicy,
  AutoEvolveRun,
  AutoEvolveStop
} from '../../../../shared/auto-evolve-center-types'
import {
  activePolicies,
  centerRunState,
  decisionGroupActionable,
  decisionGroupSignature,
  deniedChoices,
  eligibleRuns,
  evaluateRequestedDecision,
  formatCenterAge,
  formatCenterDuration,
  formatCenterRemaining,
  groupDecisionItems,
  isDecisionOptionSubmittable,
  isDecisionScopeLockedToOnce,
  itemReady,
  partitionCenterItems,
  policyPreview,
  recentCenterItems,
  reportKpis,
  runSummary,
  scopeAvailability,
  uniqueStops
} from './auto-evolve-center-model'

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

  it('passes decision.context through grouping and reflects context changes in signature', () => {
    const context = {
      worktreeId: 'repo-a::/tmp/wt-419',
      terminalHandle: 'term_419',
      agentStatus: { status: 'permission' }
    }
    const streams = partitionCenterItems(
      makeSnapshot({
        items: [
          makeItem({
            id: 'perm-1',
            decision: makeDecision({
              key: 'perm-key',
              type: 'permission',
              options: ['continue', 'keep_waiting'],
              recommended: 'continue',
              context
            })
          })
        ]
      })
    )
    expect(streams.decisionGroups).toHaveLength(1)
    expect(streams.decisionGroups[0]?.decision.context).toEqual(context)

    const changed = groupDecisionItems([
      makeItem({
        id: 'perm-1',
        decision: makeDecision({
          key: 'perm-key',
          type: 'permission',
          options: ['continue', 'keep_waiting'],
          recommended: 'continue',
          context: { ...context, terminalHandle: 'term_other' }
        })
      })
    ])[0]
    expect(decisionGroupSignature(changed)).not.toBe(
      decisionGroupSignature(streams.decisionGroups[0])
    )
  })

  it('locks permission decisions to once scope and marks keep_waiting non-submittable', () => {
    const permissionGroup = groupDecisionItems([
      makeItem({
        repo: 'repo-a',
        decision: makeDecision({
          key: 'perm-1',
          type: 'permission',
          options: ['continue', 'keep_waiting'],
          recommended: 'continue'
        })
      })
    ])[0]
    expect(isDecisionScopeLockedToOnce(permissionGroup.decision)).toBe(true)
    expect(isDecisionOptionSubmittable(permissionGroup.decision, 'continue')).toBe(true)
    expect(isDecisionOptionSubmittable(permissionGroup.decision, 'keep_waiting')).toBe(false)
    expect(isDecisionOptionSubmittable(makeDecision({ type: 'technical' }), 'keep_waiting')).toBe(
      true
    )

    const avail = scopeAvailability(permissionGroup, [makeRun({ repo: 'repo-a' })], NOW)
    expect(avail).toEqual({
      once: { available: true, projects: [] },
      project: { available: false, projects: [] },
      all: { available: false, projects: [] },
      deny: { available: false, projects: [] }
    })
  })
})

describe('evaluateRequestedDecision', () => {
  const groups = groupDecisionItems([
    makeItem({ id: 'a', decision: makeDecision({ key: 'k1' }) }),
    makeItem({ id: 'b', decision: makeDecision({ key: 'k2', question: 'Other?' }) })
  ])

  it('matches a live unexpired group and never falls back to another', () => {
    const evaluation = evaluateRequestedDecision(groups, { key: 'k1' }, NOW)
    expect(evaluation.status).toBe('matched')
    expect(evaluateRequestedDecision(groups, { key: 'gone' }, NOW).status).toBe('missing')
  })

  it('reports expired and signature drift instead of matching', () => {
    const expired = groupDecisionItems([
      makeItem({ decision: makeDecision({ key: 'k3', validUntil: NOW - 1 }) })
    ])
    expect(
      evaluateRequestedDecision(expired, { key: 'k3' }, NOW).status
    ).toBe('expired')
    const group = groups[0]
    const signature = decisionGroupSignature(group)
    expect(evaluateRequestedDecision(groups, { key: 'k1', signature }, NOW).status).toBe(
      'matched'
    )
    const drifted = groupDecisionItems([
      makeItem({ id: 'a2', decision: makeDecision({ key: 'k1' }) })
    ])[0]
    expect(
      evaluateRequestedDecision([drifted], { key: 'k1', signature }, NOW).status
    ).toBe('changed')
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

  it('excludes paused, expired and policy-blocked runs from eligibility', () => {
    const runs = [
      makeRun({ repo: 'repo-a' }),
      makeRun({ repo: 'repo-b', paused: true }),
      makeRun({ repo: 'repo-c', deadlineAt: NOW - 1 }),
      makeRun({ repo: 'repo-d', paused: false, policyBlocked: true })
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

describe('recentCenterItems', () => {
  it('sorts by latest activity and respects the limit', () => {
    const items = [
      makeItem({ id: 'old', activityAt: NOW - 10_000 }),
      makeItem({ id: 'new', activityAt: NOW }),
      makeItem({ id: 'mid', startedAt: NOW - 5_000 }),
      makeItem({ id: 'none' })
    ]
    expect(recentCenterItems(items).map((item) => item.id)).toEqual([
      'new',
      'mid',
      'old',
      'none'
    ])
    expect(recentCenterItems(items, 2).map((item) => item.id)).toEqual(['new', 'mid'])
  })
})

describe('centerRunState', () => {
  const stop = (overrides: Partial<AutoEvolveStop> = {}): AutoEvolveStop => ({
    repo: 'repo-a',
    code: 'admission_unverified',
    scope: 'pool',
    target: 'pool-a',
    reason: 'admission check failed',
    ...overrides
  })

  it('reports none without runs and expired when every deadline passed', () => {
    expect(centerRunState([], [], NOW).kind).toBe('none')
    expect(centerRunState([makeRun({ deadlineAt: NOW - 1 })], [], NOW).kind).toBe('expired')
  })

  it('reports running while a live run still has start capacity', () => {
    expect(centerRunState([makeRun({ startsUsed: 1, maxStarts: 2 })], [], NOW).kind).toBe(
      'running'
    )
    // maxStarts 0 is uncapped.
    expect(centerRunState([makeRun({ startsUsed: 9, maxStarts: 0 })], [], NOW).kind).toBe(
      'running'
    )
  })

  it('reports exhausted when every live run used its round', () => {
    const state = centerRunState(
      [makeRun({ startsUsed: 2, maxStarts: 2 }), makeRun({ repo: 'repo-b', startsUsed: 1, maxStarts: 1 })],
      [],
      NOW
    )
    expect(state.kind).toBe('exhausted')
  })

  it('reports paused with the first stop as the reason', () => {
    const state = centerRunState(
      [makeRun({ paused: true })],
      [stop(), stop({ target: 'pool-b', code: 'pool_cooldown' })],
      NOW
    )
    expect(state.kind).toBe('paused')
    expect(state.stop?.target).toBe('pool-a')
  })
})

describe('uniqueStops', () => {
  it('collapses identical scope/target/code rows across state dirs', () => {
    const stops: AutoEvolveStop[] = [
      { repo: 'repo-a', code: 'admission_unverified', scope: 'pool', target: 'pool-a' },
      { repo: 'repo-a', code: 'admission_unverified', scope: 'pool', target: 'pool-a' },
      { repo: 'repo-a', code: 'pool_cooldown', scope: 'pool', target: 'pool-b' }
    ]
    expect(uniqueStops(stops)).toHaveLength(2)
    expect(uniqueStops(undefined)).toEqual([])

    const admitted = uniqueStops([
      {
        repo: 'repo-a',
        code: 'pool_cooldown',
        scope: 'pool',
        target: 'pool-c',
        poolAdmitted: false,
        reason: 'stale'
      },
      {
        repo: 'repo-a',
        code: 'pool_cooldown',
        scope: 'pool',
        target: 'pool-c',
        poolAdmitted: true,
        reason: 'fresh'
      }
    ])
    expect(admitted).toHaveLength(1)
    expect(admitted[0]).toMatchObject({ poolAdmitted: true, reason: 'fresh' })
  })
})

describe('reportKpis', () => {
  it('counts deliveries, pending reviews, average duration and zero-touch share', () => {
    const kpis = reportKpis(
      makeSnapshot({
        items: [
          makeItem({ id: 'a', kind: 'notification', state: 'Accepted', durationMs: 60_000, interventions: 0 }),
          makeItem({ id: 'b', kind: 'review', state: 'ReadyForReview', durationMs: 120_000, interventions: 0 }),
          makeItem({ id: 'c', kind: 'notification', state: 'Running', durationMs: 180_000, interventions: 2 }),
          makeItem({ id: 'd', kind: 'notification', state: 'Failed', merged: true, interventions: null })
        ]
      })
    )
    expect(kpis.delivered).toBe(2)
    expect(kpis.pendingReview).toBe(1)
    expect(kpis.avgDurationMs).toBe(120_000)
    // Three recorded counts (0, 0, 2); the null is unknown, not zero.
    expect(kpis.zeroTouchPercent).toBe(67)
  })

  it('reports null averages when no durations or intervention counts exist', () => {
    const kpis = reportKpis(makeSnapshot({ items: [makeItem()] }))
    expect(kpis.avgDurationMs).toBeNull()
    expect(kpis.zeroTouchPercent).toBeNull()
  })

  it('counts a task-flow merged Failed attempt as delivered', () => {
    const kpis = reportKpis(
      makeSnapshot({
        items: [
          makeItem({
            id: 'm',
            kind: 'notification',
            state: 'Failed',
            taskFlow: { state: 'merged' }
          })
        ]
      })
    )
    expect(kpis.delivered).toBe(1)
  })
})

describe('partitionCenterItems', () => {
  it('sorts notifications by latest activity, newest first', () => {
    const streams = partitionCenterItems(
      makeSnapshot({
        items: [
          makeItem({ id: 'old', kind: 'notification', activityAt: NOW - 10_000 }),
          makeItem({ id: 'new', kind: 'notification', startedAt: NOW }),
          makeItem({ id: 'mid', kind: 'notification', activityAt: NOW - 5_000 })
        ]
      })
    )
    expect(streams.notifications.map((item) => item.id)).toEqual(['new', 'mid', 'old'])
  })

  it('keeps a task-flow merged delivery out of the delivery queue', () => {
    const streams = partitionCenterItems(
      makeSnapshot({
        items: [
          makeItem({ id: 'd', kind: 'delivery', taskFlow: { state: 'merged' } }),
          makeItem({ id: 'p', kind: 'delivery', taskFlow: { state: 'pending_merge' } })
        ]
      })
    )
    expect(streams.deliveries.map((item) => item.id)).toEqual(['p'])
  })
})

describe('formatCenterAge / formatCenterDuration', () => {
  it('formats ages and durations compactly', () => {
    expect(formatCenterAge(NOW - 30_000, NOW)).toBe('just now')
    expect(formatCenterAge(NOW - 5 * 60_000, NOW)).toBe('5m ago')
    expect(formatCenterAge(NOW - 3 * 3_600_000, NOW)).toBe('3h ago')
    expect(formatCenterAge(NOW - 50 * 3_600_000, NOW)).toBe('2d ago')
    expect(formatCenterDuration(45_000)).toBe('45s')
    expect(formatCenterDuration(552_000)).toBe('9m 12s')
    expect(formatCenterDuration(3_840_000)).toBe('1h 4m')
  })
})

