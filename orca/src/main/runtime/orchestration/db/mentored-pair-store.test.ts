import { afterEach, describe, expect, it } from 'vitest'
import { OrchestrationDb } from './orchestration-db'
import type { MentoredPairInput } from './mentored-pair-store'

function pairInput(overrides: Partial<MentoredPairInput> = {}): MentoredPairInput {
  return {
    worktreeId: 'repo-1::/tmp/work',
    runId: 'run-1',
    worker: {
      handle: 'term_worker',
      ptyId: 'pty-worker',
      incarnationId: 'inc-w1',
      executionHostId: 'local'
    },
    mentor: {
      handle: 'term_mentor',
      ptyId: 'pty-mentor',
      incarnationId: 'inc-m1',
      executionHostId: 'local'
    },
    workerAgent: 'claude',
    mentorAgent: 'codex',
    mentorModel: 'gpt-5',
    layout: 'split',
    status: 'active',
    source: 'ui',
    releasedAt: null,
    lastTurnCount: null,
    barDismissed: false,
    createdAt: 1_000,
    ...overrides
  }
}

let db: OrchestrationDb
afterEach(() => db?.close())

describe('mentored pair store', () => {
  it('round-trips a full record', () => {
    db = new OrchestrationDb(':memory:')
    const written = db.upsertMentoredPair(pairInput())

    expect(written).toMatchObject({
      worktreeId: 'repo-1::/tmp/work',
      runId: 'run-1',
      workerAgent: 'claude',
      mentorAgent: 'codex',
      mentorModel: 'gpt-5',
      layout: 'split',
      status: 'active',
      source: 'ui',
      barDismissed: false,
      createdAt: 1_000
    })
    expect(db.readMentoredPair('repo-1::/tmp/work')).toEqual(written)
  })

  it('replaces the row on a second upsert for the same worktree', () => {
    db = new OrchestrationDb(':memory:')
    db.upsertMentoredPair(pairInput())
    const next = db.upsertMentoredPair(
      pairInput({ runId: 'run-2', status: 'released', releasedAt: 2_000 })
    )

    expect(next.runId).toBe('run-2')
    expect(next.status).toBe('released')
    expect(next.releasedAt).toBe(2_000)
    // created_at survives a re-upsert; updated_at moves forward.
    expect(next.createdAt).toBe(1_000)
    expect(db.listMentoredPairs()).toHaveLength(1)
  })

  it('onlyIfAbsent keeps an existing runtime row over a stale client copy', () => {
    db = new OrchestrationDb(':memory:')
    db.upsertMentoredPair(pairInput({ runId: 'run-runtime', source: 'auto_evolve' }))

    const migrated = db.upsertMentoredPair(
      pairInput({ runId: 'run-stale', status: 'released', source: 'ui' }),
      { onlyIfAbsent: true }
    )

    expect(migrated.runId).toBe('run-runtime')
    expect(migrated.source).toBe('auto_evolve')
    expect(migrated.status).toBe('active')
  })

  it('onlyIfAbsent still inserts when no row exists', () => {
    db = new OrchestrationDb(':memory:')
    const written = db.upsertMentoredPair(pairInput(), { onlyIfAbsent: true })
    expect(written.worktreeId).toBe('repo-1::/tmp/work')
  })

  it('patches only the mutable lifecycle fields', () => {
    db = new OrchestrationDb(':memory:')
    db.upsertMentoredPair(pairInput())

    const patched = db.patchMentoredPair('repo-1::/tmp/work', {
      status: 'released',
      releasedAt: 5_000,
      lastTurnCount: 7,
      barDismissed: true
    })

    expect(patched).toMatchObject({
      status: 'released',
      releasedAt: 5_000,
      lastTurnCount: 7,
      barDismissed: true,
      runId: 'run-1'
    })
    expect(() =>
      db.patchMentoredPair('repo-1::/missing', { status: 'released' })
    ).toThrow('mentored_pair_record_missing')
  })

  it('lists all pairs or filters by worktree', () => {
    db = new OrchestrationDb(':memory:')
    db.upsertMentoredPair(pairInput())
    db.upsertMentoredPair(pairInput({ worktreeId: 'repo-1::/tmp/other' }))

    expect(db.listMentoredPairs()).toHaveLength(2)
    expect(db.listMentoredPairs('repo-1::/tmp/other').map((p) => p.worktreeId)).toEqual([
      'repo-1::/tmp/other'
    ])
    expect(db.listMentoredPairs('repo-1::/tmp/missing')).toEqual([])
  })

  it('deletes by worktree and reports whether a row existed', () => {
    db = new OrchestrationDb(':memory:')
    db.upsertMentoredPair(pairInput())

    expect(db.deleteMentoredPair('repo-1::/tmp/work')).toBe(true)
    expect(db.readMentoredPair('repo-1::/tmp/work')).toBeNull()
    expect(db.deleteMentoredPair('repo-1::/tmp/work')).toBe(false)
  })
})
