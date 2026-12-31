import { describe, expect, it } from 'vitest'
import type {
  AutoEvolveCenterSnapshot,
  AutoEvolveMergeTrain
} from '../../../../shared/auto-evolve-center-types'
import {
  defaultMergeTrainKey,
  isHistoricalObservation,
  mergeTrainGroupLabel,
  mergeTrainGroups,
  mergeTrainIsolatedCount,
  mergeTrainMetrics,
  mergeTrainTabVisible,
  visibleMergeTrains
} from './auto-evolve-merge-train-model'

function snapshot(mergeTrain: AutoEvolveMergeTrain[]): AutoEvolveCenterSnapshot {
  return { runs: [], items: [], policies: [], mergeTrain }
}

function train(overrides: Partial<AutoEvolveMergeTrain>): AutoEvolveMergeTrain {
  return {
    repo: 'id:repo-test',
    targetBranch: 'main',
    enabled: true,
    state: 'running',
    ...overrides
  }
}

describe('auto-evolve-merge-train-model', () => {
  it('shows enabled, queued, isolated, and error trains but hides inert ones', () => {
    const snapshotValue = snapshot([
      train({ enabled: true }),
      train({ repo: 'id:queued', enabled: false, queue: [{ prIndex: 1 }] }),
      train({ repo: 'id:isolated', enabled: false, isolated: [{ code: 'merge_conflict' }] }),
      train({ repo: 'id:error', enabled: false, error: 'merge_train_state_dir_missing' }),
      train({ repo: 'id:inert', enabled: false })
    ])
    expect(visibleMergeTrains(snapshotValue).map((item) => item.repo)).toEqual([
      'id:repo-test',
      'id:queued',
      'id:isolated',
      'id:error'
    ])
    expect(mergeTrainTabVisible(snapshotValue)).toBe(true)
    expect(mergeTrainTabVisible(snapshot([]))).toBe(false)
  })

  it('groups by repo + target branch and counts isolated PRs', () => {
    const snapshotValue = snapshot([
      train({ repo: 'id:a', targetBranch: 'main', isolated: [{}, {}] }),
      train({ repo: 'id:b', targetBranch: 'release', isolated: [{}] })
    ])
    const groups = mergeTrainGroups(snapshotValue)
    expect(groups.map((group) => group.key)).toEqual(['id:a::main', 'id:b::release'])
    expect(mergeTrainGroupLabel(groups[0])).toBe('id:a / main')
    expect(mergeTrainIsolatedCount(snapshotValue)).toBe(3)
    expect(defaultMergeTrainKey(snapshotValue)).toBe('id:a::main')
  })

  it('summarizes metrics including verifier slot usage', () => {
    const metrics = mergeTrainMetrics(train({
      metrics: { merged: 4, queue: 2, conflicts: 1 },
      queue: [{}, {}, {}],
      isolated: [{}],
      verifierPool: [
        { verifierId: 'v1', inUse: true },
        { verifierId: 'v2', inUse: false }
      ]
    }))
    expect(metrics.merged).toBe(4)
    expect(metrics.pending).toBe(2)
    expect(metrics.isolated).toBe(1)
    expect(metrics.conflicts).toBe(1)
    expect(metrics.verifierBusy).toBe(1)
    expect(metrics.verifierTotal).toBe(2)
  })

  it('treats batches as historical only when an observation time exists', () => {
    expect(isHistoricalObservation(train({ observedAt: 1_700_000_000_000 }))).toBe(true)
    expect(isHistoricalObservation(train({ observedAt: null }))).toBe(false)
  })
})
