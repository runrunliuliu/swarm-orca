import { describe, expect, it } from 'vitest'
import type {
  AutoEvolveCenterSnapshot,
  AutoEvolveDecision,
  AutoEvolveGoalsProposalEntry,
  AutoEvolveItem
} from '../../../../shared/auto-evolve-center-types'
import { centerAttention } from './auto-evolve-attention-model'

const NOW = 1_000_000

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

function makeSnapshot(overrides: Partial<AutoEvolveCenterSnapshot> = {}): AutoEvolveCenterSnapshot {
  return { runs: [], items: [], policies: [], ...overrides }
}

describe('centerAttention', () => {
  const DEADLINE = NOW + 38 * 60_000

  function decisionItem(
    id: string,
    key: string,
    taskKey: string,
    repo = 'repo-a',
    overrides: Partial<AutoEvolveItem> = {}
  ): AutoEvolveItem {
    return makeItem({
      id,
      repo,
      taskKey,
      project: 'owner/repo',
      decision: makeDecision({ key, validUntil: DEADLINE, impact: 'high' }),
      ...overrides
    })
  }

  it('counts two decision groups blocking 3+2 deduped tasks with 6 reviews and a 38m deadline', () => {
    const attention = centerAttention(
      makeSnapshot({
        items: [
          // Group k1 blocks three tasks; one task is referenced twice and
          // must not inflate the count.
          decisionItem('a1', 'k1', 'task-1'),
          decisionItem('a2', 'k1', 'task-2'),
          decisionItem('a3', 'k1', 'task-3'),
          // Same repo + taskKey referenced by a second item: deduped away.
          decisionItem('a4', 'k1', 'task-3'),
          // Group k2 blocks two tasks in another repo.
          decisionItem('b1', 'k2', 'task-4', 'repo-b'),
          decisionItem('b2', 'k2', 'task-5', 'repo-b'),
          ...Array.from({ length: 6 }, (_, i) =>
            makeItem({ id: `r${i}`, kind: 'review', decision: undefined })
          ),
          makeItem({ id: 'd1', kind: 'delivery', decision: undefined }),
          makeItem({ id: 'n1', kind: 'notification', decision: undefined })
        ]
      }),
      NOW
    )

    expect(attention.confirmableCount).toBe(2)
    expect(attention.decisions.map((entry) => entry.key).sort()).toEqual(['k1', 'k2'])
    const k1 = attention.decisions.find((entry) => entry.key === 'k1')
    const k2 = attention.decisions.find((entry) => entry.key === 'k2')
    expect(k1?.blockedTasks).toBe(3)
    expect(k2?.blockedTasks).toBe(2)
    // 3 + 2 distinct tasks; the duplicate task-3 reference added nothing.
    expect(attention.blockedTasks).toBe(5)
    expect(attention.reviewCount).toBe(6)
    expect(attention.reviews).toHaveLength(6)
    expect(attention.nearestValidUntil).toBe(DEADLINE)
    expect(DEADLINE - NOW).toBe(38 * 60_000)
    // Projects attribute by repo identity; deliveries/notifications excluded.
    expect(attention.projects.map((p) => p.repo).sort()).toEqual(['repo-a', 'repo-b'])
    expect(attention.expiredCount).toBe(0)
  })

  it('reclassifies a group as expired once its validUntil passes', () => {
    const snapshot = makeSnapshot({
      items: [decisionItem('a1', 'k1', 'task-1')]
    })
    const live = centerAttention(snapshot, NOW)
    expect(live.decisions[0]?.state).toBe('actionable')
    expect(live.confirmableCount).toBe(1)
    expect(live.nearestValidUntil).toBe(DEADLINE)

    const after = centerAttention(snapshot, DEADLINE)
    expect(after.decisions[0]?.state).toBe('expired')
    expect(after.decisions[0]?.blockedReason).toBe('expired')
    expect(after.confirmableCount).toBe(0)
    expect(after.blockedTasks).toBe(0)
    expect(after.nearestValidUntil).toBeNull()
    expect(after.expiredCount).toBe(1)
  })

  it('keeps pending-recheck groups out of the confirmable count with their reason', () => {
    const attention = centerAttention(
      makeSnapshot({
        items: [
          decisionItem('a1', 'k1', 'task-1', 'repo-a', { baselineOk: false }),
          decisionItem('a2', 'k1', 'task-2', 'repo-a', { authorizationOk: false })
        ]
      }),
      NOW
    )
    expect(attention.confirmableCount).toBe(0)
    expect(attention.pendingCount).toBe(1)
    const entry = attention.decisions[0]
    expect(entry?.state).toBe('pending')
    expect(entry?.blockedReason).toBe('baseline,authorization')
    // Still a live (unexpired) request: counts toward blocked tasks and deadline.
    expect(attention.blockedTasks).toBe(2)
    expect(attention.nearestValidUntil).toBe(DEADLINE)
  })

  it('counts backend-expired decision notifications separately with their reason', () => {
    const attention = centerAttention(
      makeSnapshot({
        items: [
          makeItem({
            id: 'x1',
            kind: 'notification',
            decision: undefined,
            reason: 'decision_expired'
          }),
          makeItem({ id: 'x2', kind: 'notification', decision: undefined, reason: 'quota_wait' })
        ]
      }),
      NOW
    )
    expect(attention.expiredCount).toBe(1)
    expect(attention.expiredItems.map((item) => item.id)).toEqual(['x1'])
    expect(attention.expiredItems[0]?.reason).toBe('decision_expired')
    expect(attention.confirmableCount).toBe(0)
    expect(attention.nearestValidUntil).toBeNull()
  })

  it('maps only known impact levels and sorts actionable high-impact first', () => {
    const attention = centerAttention(
      makeSnapshot({
        items: [
          // Unknown impact, earlier deadline — must not outrank high impact.
          decisionItem('u1', 'k-unknown', 't1', 'repo-a', {
            decision: makeDecision({ key: 'k-unknown', impact: 'two tasks', validUntil: NOW + 60_000 })
          }),
          decisionItem('h1', 'k-high', 't2', 'repo-a', {
            decision: makeDecision({ key: 'k-high', impact: 'HIGH', validUntil: DEADLINE })
          }),
          decisionItem('l1', 'k-low', 't3', 'repo-a', {
            decision: makeDecision({ key: 'k-low', impact: 'low', validUntil: NOW + 30_000 })
          })
        ]
      }),
      NOW
    )
    expect(attention.decisions.map((entry) => entry.key)).toEqual([
      'k-high',
      'k-low',
      'k-unknown'
    ])
    expect(attention.decisions.map((entry) => entry.impactLevel)).toEqual([
      'high',
      'low',
      'unknown'
    ])
    // Same state+level ties fall back to deadline, then blocked count, then key.
    const tied = centerAttention(
      makeSnapshot({
        items: [
          decisionItem('z1', 'k-b', 't1', 'repo-a', {
            decision: makeDecision({ key: 'k-b', impact: 'high', validUntil: DEADLINE })
          }),
          decisionItem('z2', 'k-a', 't2', 'repo-a', {
            decision: makeDecision({ key: 'k-a', impact: 'high', validUntil: DEADLINE })
          })
        ]
      }),
      NOW
    )
    expect(tied.decisions.map((entry) => entry.key)).toEqual(['k-a', 'k-b'])
  })

  it('lists pending Goals proposals separately from decision groups (#770)', () => {
    const proposalEntry = (
      repo: string,
      pending: boolean
    ): AutoEvolveGoalsProposalEntry => ({
      repo,
      pending: pending
        ? {
            id: `prop-${repo}`,
            repo,
            status: 'pending',
            baseVersion: 3,
            targetVersion: 4
          }
        : null,
      history: []
    })
    const attention = centerAttention(
      makeSnapshot({
        goalProposals: [proposalEntry('repo-b', true), proposalEntry('repo-a', true), proposalEntry('repo-c', false)]
      }),
      NOW
    )

    expect(attention.goalProposals.map((entry) => entry.repo)).toEqual(['repo-a', 'repo-b'])
    expect(attention.goalProposals[0]?.proposal.id).toBe('prop-repo-a')
    // Proposals never join itemReady decision groups or their counts.
    expect(attention.decisions).toHaveLength(0)
    expect(attention.confirmableCount).toBe(0)
    expect(attention.nearestValidUntil).toBeNull()
  })
})
