import { describe, expect, it } from 'vitest'
import type {
  AutoEvolveGoalSummary,
  AutoEvolveGoalVersionStats,
  AutoEvolveGoalsComparison,
  AutoEvolveGoalsStats,
  AutoEvolveGoalRankRow
} from '../../../../shared/auto-evolve-center-types'
import {
  findAutoEvolveGoalsEntry,
  sameAutoEvolveRepo
} from './auto-evolve-goals-index'
import {
  formatGoalRate,
  goalHitCounts,
  goalVersionLabel,
  statsForCurrentVersion
} from './auto-evolve-goals-model'

function rankRow(overrides: Partial<AutoEvolveGoalRankRow> = {}): AutoEvolveGoalRankRow {
  return {
    issue: 1,
    admitted: true,
    baselineRank: 1,
    goalRank: 1,
    headChange: 'same',
    goalVersion: 3,
    matchedGoals: [],
    primaryGoal: null,
    deferred: false,
    deferredReason: null,
    reasons: [],
    ...overrides
  }
}

function matchedGoal(id: string): AutoEvolveGoalSummary {
  return {
    id,
    title: `goal ${id}`,
    priority: 'P0',
    deferred: false,
    via: ['label:x']
  }
}

function comparisonWith(ranking: AutoEvolveGoalRankRow[]): AutoEvolveGoalsComparison {
  return {
    status: 'active',
    version: 3,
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
    ranking
  }
}

function versionStats(version: number | null, label: string): AutoEvolveGoalVersionStats {
  return {
    version,
    label,
    at: null,
    sampleSize: 0,
    completed: 0,
    failed: 0,
    inProgress: 0,
    completionRate: null,
    avgDurationMs: null,
    durationUnknown: 0,
    interventionRate: null,
    interventionUnknown: 0
  }
}

describe('goalHitCounts', () => {
  it('counts admitted rows only and aggregates per goal id', () => {
    const counts = goalHitCounts(
      comparisonWith([
        rankRow({ matchedGoals: [matchedGoal('g1'), matchedGoal('g2')] }),
        rankRow({ issue: 2, matchedGoals: [matchedGoal('g1')] }),
        rankRow({ issue: 3, admitted: false, matchedGoals: [matchedGoal('g1')] })
      ])
    )
    expect(counts.get('g1')).toBe(2)
    expect(counts.get('g2')).toBe(1)
  })

  it('returns an empty map without a comparison', () => {
    expect(goalHitCounts(null).size).toBe(0)
  })
})

describe('formatGoalRate', () => {
  it('keeps unknown rates unknown instead of rendering zero', () => {
    expect(formatGoalRate(null)).toBe('—')
    expect(formatGoalRate(0)).toBe('0.0%')
    expect(formatGoalRate(0.8333)).toBe('83.3%')
  })
})

describe('goalVersionLabel / statsForCurrentVersion', () => {
  const stats: AutoEvolveGoalsStats = {
    schemaVersion: 1,
    configured: true,
    versions: [],
    stats: [versionStats(2, 'v2'), versionStats(3, 'v3')],
    methodology: ''
  }

  it('labels versions and finds the row matching the current version', () => {
    expect(goalVersionLabel(3)).toBe('goals.v3')
    expect(goalVersionLabel(null)).toBe('—')
    expect(statsForCurrentVersion(stats, 3)?.label).toBe('v3')
    expect(statsForCurrentVersion(stats, null)).toBeNull()
    expect(statsForCurrentVersion(null, 3)).toBeNull()
  })
})

describe('sameAutoEvolveRepo / findAutoEvolveGoalsEntry', () => {
  it('matches repo ids with or without the id: prefix', () => {
    expect(sameAutoEvolveRepo('id:repo-1', 'repo-1')).toBe(true)
    expect(sameAutoEvolveRepo('repo-1', 'repo-1')).toBe(true)
    expect(sameAutoEvolveRepo('id:repo-1', 'repo-2')).toBe(false)
  })

  it('finds the goals index entry for a sidebar repo row', () => {
    const index = [
      { repo: 'id:repo-1', project: 'o/r1', goalsVersion: 3, goalCount: 2, deferredCount: 1 },
      { repo: 'id:repo-2', goalsVersion: null, goalCount: 0, deferredCount: 0 }
    ]
    expect(findAutoEvolveGoalsEntry(index, 'repo-1')?.goalsVersion).toBe(3)
    expect(findAutoEvolveGoalsEntry(index, 'repo-9')).toBeUndefined()
  })
})
