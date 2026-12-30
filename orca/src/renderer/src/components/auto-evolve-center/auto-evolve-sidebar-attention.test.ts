import { describe, expect, it } from 'vitest'
import type {
  AutoEvolveCenterSnapshot,
  AutoEvolveDecision,
  AutoEvolveItem
} from '../../../../shared/auto-evolve-center-types'
import type { Worktree } from '../../../../shared/worktree/types'
import type { TaskListRow } from '@/lib/task-workbench/task-list'
import { partitionCenterItems } from './auto-evolve-center-model'
import {
  blockedDecisionsForRepo,
  blockedDecisionsForTaskRow,
  blockedDecisionsForWorktree,
  decisionGroupSignature,
  evaluateRequestedDecision,
  summarizeAutoEvolveAttention
} from './auto-evolve-sidebar-attention'

const NOW = 1_800_000_000_000

function makeDecision(overrides: Partial<AutoEvolveDecision> = {}): AutoEvolveDecision {
  return {
    key: 'storage-split',
    question: 'Move task state into standalone storage?',
    options: ['A', 'B'],
    validUntil: NOW + 38 * 60_000,
    type: 'technical',
    impact: 'High impact',
    recommended: 'A',
    comparison: {
      A: { benefit: 'Single source of truth', cost: 'Schema check', risk: 'Low' }
    },
    consequence: '3 tasks remain blocked without auto-approval.',
    evidence: 'repro.log',
    rollback: 'Keep legacy store',
    reversibility: 'Reversible',
    ...overrides
  }
}

function makeItem(id: string, overrides: Partial<AutoEvolveItem> = {}): AutoEvolveItem {
  return {
    id,
    repo: 'id:repo-swarm',
    project: 'runrunliuliu/swarm-orca',
    issue: 272,
    title: `Task ${id}`,
    state: 'blocked',
    kind: 'decision',
    reason: 'needs decision',
    head: 'abc123',
    baselineOk: true,
    authorizationOk: true,
    budgetOk: true,
    decision: makeDecision(),
    ...overrides
  }
}

function makeSnapshot(items: AutoEvolveItem[]): AutoEvolveCenterSnapshot {
  return {
    runs: [
      {
        repo: 'id:repo-swarm',
        project: 'runrunliuliu/swarm-orca',
        startsUsed: 1,
        maxStarts: 5,
        deadlineAt: NOW + 3_600_000,
        paused: false
      }
    ],
    items,
    policies: []
  }
}

function makeWorktree(overrides: Partial<Worktree> = {}): Worktree {
  return {
    id: 'wt-1',
    repoId: 'repo-swarm',
    path: '/tmp/wt-1',
    head: 'abc123',
    branch: 'task-records',
    isBare: false,
    isMainWorktree: false,
    displayName: 'task-records',
    comment: '',
    linkedIssue: null,
    linkedPR: null,
    linkedLinearIssue: null,
    isArchived: false,
    isUnread: false,
    isPinned: false,
    sortOrder: 0,
    lastActivityAt: NOW,
    ...overrides
  }
}

describe('sidebar attention', () => {
  it('summarizes 2 decisions, 5 deduplicated blocked tasks, 38m nearest deadline, and 6 independent reviews', () => {
    const permissionDecision = makeDecision({
      key: 'shared-button-scope',
      question: 'Allow editing shared components?',
      type: 'permission',
      validUntil: NOW + 120 * 60_000
    })
    const snapshot = makeSnapshot([
      makeItem('d1', { repo: 'id:repo-swarm', issue: 272 }),
      makeItem('d2', { repo: 'id:repo-swarm', issue: 274 }),
      makeItem('d3', { repo: 'id:repo-swarm', issue: 275 }),
      // Duplicate (repo, issue) under another decision must not inflate deduplicated blocked count.
      makeItem('d3-dup', {
        repo: 'repo-swarm',
        issue: 275,
        decision: permissionDecision
      }),
      makeItem('d4', {
        repo: 'id:repo-web',
        project: 'org/orca-web',
        issue: 401,
        decision: permissionDecision
      }),
      makeItem('d5', {
        repo: 'id:repo-web',
        project: 'org/orca-web',
        issue: 402,
        decision: permissionDecision
      }),
      ...Array.from({ length: 6 }, (_, index) =>
        makeItem(`r${index + 1}`, {
          kind: 'review',
          issue: 500 + index,
          decision: undefined
        })
      )
    ])

    const summary = summarizeAutoEvolveAttention(snapshot, NOW)
    expect(summary.runState.kind).toBe('running')
    expect(summary.decisionCount).toBe(2)
    expect(summary.blockedTaskCount).toBe(5)
    expect(summary.nearestRemainingMs).toBe(38 * 60_000)
    expect(summary.reviewCount).toBe(6)
    expect(summary.hasPending).toBe(true)
  })

  it('counts guardrail stops and pending deliveries independently of decisions (#692)', () => {
    const snapshot: AutoEvolveCenterSnapshot = {
      ...makeSnapshot([]),
      stops: [
        {
          repo: 'id:repo-swarm',
          project: 'runrunliuliu/swarm-orca',
          code: 'runtime_mismatch',
          scope: 'global',
          triggeredAt: NOW
        },
        // Quota waits and manual pauses never count as circuit breaks.
        { repo: 'id:repo-swarm', code: 'user_pause', scope: 'user' },
        { repo: 'id:repo-swarm', code: 'quota_skip' }
      ],
      items: [
        makeItem('dl-pending', { kind: 'delivery', decision: undefined }),
        makeItem('dl-recorded', {
          kind: 'delivery',
          decision: undefined,
          merged: false,
          mergePrUrl: 'https://example.test/pr/1'
        }),
        makeItem('dl-merged', {
          kind: 'delivery',
          decision: undefined,
          merged: true
        }),
        makeItem('dl-flow-merged', {
          kind: 'delivery',
          decision: undefined,
          taskFlow: { state: 'merged' }
        }),
        makeItem('rv1', { kind: 'review', decision: undefined })
      ]
    }

    const summary = summarizeAutoEvolveAttention(snapshot, NOW)
    expect(summary.decisionCount).toBe(0)
    expect(summary.circuitBreakStops.map((stop) => stop.code)).toEqual(['runtime_mismatch'])
    expect(summary.pendingDeliveryCount).toBe(1)
    expect(summary.reviewCount).toBe(1)
    expect(summary.hasPending).toBe(true)
  })

  it('counts admitted pool resumes once per repo+pool and keeps circuit-break pools on the guardrail row (#712)', () => {
    const snapshot: AutoEvolveCenterSnapshot = {
      ...makeSnapshot([]),
      stops: [
        {
          repo: 'id:repo-swarm',
          project: 'runrunliuliu/swarm-orca',
          scope: 'pool',
          target: 'pool-a',
          code: 'pool_cooldown',
          triggeredAt: NOW,
          poolAdmitted: true
        },
        {
          repo: 'id:repo-web',
          project: 'org/orca-web',
          scope: 'pool',
          target: 'pool-a',
          code: 'pool_held',
          triggeredAt: NOW,
          poolAdmitted: true
        },
        // Same pool id in another repo still counts as its own repo+pool candidate.
        {
          repo: 'id:repo-web',
          project: 'org/orca-web',
          scope: 'pool',
          target: 'pool-a',
          code: 'window_below_reserve',
          triggeredAt: NOW,
          poolAdmitted: true
        },
        {
          repo: 'id:repo-swarm',
          project: 'runrunliuliu/swarm-orca',
          scope: 'pool',
          target: 'pool-c',
          code: 'consecutive_failures',
          triggeredAt: NOW,
          poolAdmitted: true
        },
        {
          repo: 'id:repo-swarm',
          project: 'runrunliuliu/swarm-orca',
          scope: 'pool',
          target: 'pool-c',
          code: 'window_below_reserve',
          triggeredAt: NOW,
          poolAdmitted: true
        },
        // Not admitted yet: no resume reminder.
        {
          repo: 'id:repo-swarm',
          project: 'runrunliuliu/swarm-orca',
          scope: 'pool',
          target: 'pool-d',
          code: 'pool_cooldown',
          triggeredAt: NOW,
          poolAdmitted: false
        },
        // Missing target / unknown scope never become resume candidates.
        {
          repo: 'id:repo-swarm',
          project: 'runrunliuliu/swarm-orca',
          scope: 'pool',
          code: 'pool_cooldown',
          triggeredAt: NOW,
          poolAdmitted: true
        },
        {
          repo: 'id:repo-web',
          project: 'org/orca-web',
          target: 'pool-unknown',
          code: 'pool_held',
          triggeredAt: NOW,
          poolAdmitted: true
        }
      ]
    }

    const summary = summarizeAutoEvolveAttention(snapshot, NOW)
    expect(summary.resumablePoolStops.map((stop) => `${stop.repo}|${stop.target}`).sort()).toEqual([
      'id:repo-swarm|pool-a',
      'id:repo-web|pool-a'
    ])
    expect(summary.circuitBreakStops).toHaveLength(1)
    expect(summary.circuitBreakStops[0].code).toBe('consecutive_failures')
    expect(summary.circuitBreakStops[0].target).toBe('pool-c')
    expect(summary.hasPending).toBe(true)
  })

  it('keeps a mixed pool on the guardrail row while carrying the admitted observation (#712)', () => {
    const snapshot: AutoEvolveCenterSnapshot = {
      ...makeSnapshot([]),
      stops: [
        {
          repo: 'id:repo-swarm',
          project: 'runrunliuliu/swarm-orca',
          scope: 'pool',
          target: 'pool-mixed',
          code: 'consecutive_failures',
          triggeredAt: NOW,
          poolAdmitted: false
        },
        {
          repo: 'id:repo-swarm',
          project: 'runrunliuliu/swarm-orca',
          scope: 'pool',
          target: 'pool-mixed',
          code: 'pool_cooldown',
          triggeredAt: NOW,
          poolAdmitted: true,
          poolObservedAt: NOW + 1_000
        }
      ]
    }

    const summary = summarizeAutoEvolveAttention(snapshot, NOW)
    expect(summary.resumablePoolStops).toEqual([])
    expect(summary.circuitBreakStops).toHaveLength(1)
    expect(summary.circuitBreakStops[0]).toMatchObject({
      code: 'consecutive_failures',
      target: 'pool-mixed',
      poolAdmitted: true,
      poolObservedAt: NOW + 1_000
    })
  })

  it('marks hasPending false when no decisions, stops, reviews, or deliveries exist', () => {
    const summary = summarizeAutoEvolveAttention(makeSnapshot([]), NOW)
    expect(summary.hasPending).toBe(false)
    expect(summary.circuitBreakStops).toEqual([])
    expect(summary.pendingDeliveryCount).toBe(0)
  })

  it('marks repos, worktrees, and task rows only on verified association', () => {
    const snapshot = makeSnapshot([
      makeItem('d1', { repo: 'id:repo-swarm', issue: 272 }),
      makeItem('d2', {
        repo: 'id:repo-unlinked',
        issue: 999,
        decision: makeDecision({ key: 'unlinked-key' })
      })
    ])

    const { decisionGroups } = summarizeAutoEvolveAttention(snapshot, NOW)
    expect(blockedDecisionsForRepo(decisionGroups, 'repo-swarm').blockedTaskCount).toBe(1)
    expect(blockedDecisionsForRepo(decisionGroups, 'repo-other').blockedTaskCount).toBe(0)

    const linkedWorktree = makeWorktree({ repoId: 'repo-swarm', linkedIssue: 272 })
    const unlinkedSameBranch = makeWorktree({
      repoId: 'repo-swarm',
      linkedIssue: null,
      branch: 'issue-272'
    })
    expect(blockedDecisionsForWorktree(decisionGroups, linkedWorktree).blockedTaskCount).toBe(1)
    expect(blockedDecisionsForWorktree(decisionGroups, unlinkedSameBranch).blockedTaskCount).toBe(0)

    const linkedTracker = {
      provider: 'github' as const,
      repoId: 'repo-swarm',
      type: 'issue' as const,
      number: 272,
      context: null,
      title: 'Lifecycle',
      closed: false,
      open: () => {},
      create: () => {}
    }
    const baseRow: TaskListRow = {
      key: 'github:issue:272',
      title: 'Lifecycle',
      source: 'swarm-orca#272',
      tracker: linkedTracker,
      linked: true,
      workspaces: [],
      archived: false,
      group: 'needs-you',
      dot: 'idle',
      agentCount: 0,
      runningCount: 0,
      agents: [],
      activeMs: null,
      lastActiveAt: null,
      projectName: 'swarm-orca',
      branch: null,
      isMainWorktree: false,
      summary: null
    }
    const giteaRow: TaskListRow = {
      ...baseRow,
      key: 'gitea:issue:272',
      tracker: { ...linkedTracker, provider: 'gitea' }
    }
    expect(blockedDecisionsForTaskRow(decisionGroups, baseRow).blockedTaskCount).toBe(1)
    expect(blockedDecisionsForTaskRow(decisionGroups, giteaRow).blockedTaskCount).toBe(1)
    expect(
      blockedDecisionsForTaskRow(decisionGroups, {
        ...baseRow,
        tracker: null,
        workspaces: [unlinkedSameBranch]
      }).blockedTaskCount
    ).toBe(0)
  })

  it('evaluates requested decision freshness without falling back to another group', () => {
    const g1Snapshot = makeSnapshot([
      makeItem('d1', { repo: 'id:repo-swarm', issue: 272, decision: makeDecision({ key: 'k1' }) }),
      makeItem('d2', {
        repo: 'id:repo-web',
        issue: 401,
        decision: makeDecision({ key: 'k2', question: 'Second question' })
      })
    ])
    const groups = partitionCenterItems(g1Snapshot).decisionGroups
    const k1 = groups.find((group) => group.key === 'k1')!
    const sig = decisionGroupSignature(k1)

    expect(evaluateRequestedDecision(groups, { key: 'k1', signature: sig }, NOW).status).toBe(
      'matched'
    )
    expect(evaluateRequestedDecision(groups, { key: 'already-gone', signature: sig }, NOW)).toEqual(
      {
        status: 'missing'
      }
    )
    expect(
      evaluateRequestedDecision(groups, { key: 'k1', signature: sig }, NOW + 60 * 60_000).status
    ).toBe('expired')
    expect(
      evaluateRequestedDecision(groups, { key: 'k1', signature: `${sig}-stale` }, NOW).status
    ).toBe('changed')
  })
})
