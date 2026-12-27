import { afterEach, describe, expect, it } from 'vitest'
import { createOrchestrationRpcHarness } from '../rpc-test-harness'
import type { MentoredPairInput } from '../../../../orchestration/db/mentored-pair-store'

const harness = createOrchestrationRpcHarness()

afterEach(() => harness.cleanup())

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
    mentorModel: null,
    layout: 'split',
    status: 'active',
    source: 'auto_evolve',
    releasedAt: null,
    lastTurnCount: null,
    barDismissed: false,
    createdAt: 1_000,
    ...overrides
  }
}

async function upsert(
  state: ReturnType<typeof harness.setup>,
  pair: MentoredPairInput = pairInput()
) {
  return harness.call(
    'orchestration.mentoredPairUpsert',
    { pair: { ...pair, createdAt: pair.createdAt ?? 1_000 } },
    state.ctx
  )
}

describe('orchestration.mentoredPair* methods', () => {
  it('upserts, lists, patches and deletes a pair', async () => {
    const state = harness.setup()
    const { pair } = (await upsert(state)) as { pair: { runId: string } }
    expect(pair.runId).toBe('run-1')

    const listed = (await harness.call(
      'orchestration.mentoredPairList',
      {},
      state.ctx
    )) as { pairs: { worktreeId: string }[] }
    expect(listed.pairs.map((p) => p.worktreeId)).toEqual(['repo-1::/tmp/work'])

    const filtered = (await harness.call(
      'orchestration.mentoredPairList',
      { worktreeId: 'repo-1::/tmp/work' },
      state.ctx
    )) as { pairs: unknown[] }
    expect(filtered.pairs).toHaveLength(1)

    const patched = (await harness.call(
      'orchestration.mentoredPairPatch',
      {
        worktreeId: 'repo-1::/tmp/work',
        runId: 'run-1',
        patch: { status: 'released', releasedAt: 9_000, lastTurnCount: 3 }
      },
      state.ctx
    )) as { pair: { status: string; releasedAt: number } }
    expect(patched.pair.status).toBe('released')
    expect(patched.pair.releasedAt).toBe(9_000)

    const deleted = (await harness.call(
      'orchestration.mentoredPairDelete',
      { worktreeId: 'repo-1::/tmp/work' },
      state.ctx
    )) as { deleted: boolean }
    expect(deleted.deleted).toBe(true)
    expect(
      (await harness.call('orchestration.mentoredPairList', {}, state.ctx)) as {
        pairs: unknown[]
      }
    ).toEqual({ pairs: [] })
  })

  it('rejects a patch whose runId does not match the stored row', async () => {
    const state = harness.setup()
    await upsert(state)

    await expect(
      harness.call(
        'orchestration.mentoredPairPatch',
        {
          worktreeId: 'repo-1::/tmp/work',
          runId: 'run-stale',
          patch: { status: 'released' }
        },
        state.ctx
      )
    ).rejects.toMatchObject({ code: 'mentored_pair_run_mismatch' })
  })

  it('rejects a patch for an unknown worktree', async () => {
    const state = harness.setup()
    await expect(
      harness.call(
        'orchestration.mentoredPairPatch',
        {
          worktreeId: 'repo-1::/tmp/missing',
          runId: 'run-1',
          patch: { status: 'released' }
        },
        state.ctx
      )
    ).rejects.toMatchObject({ code: 'mentored_pair_not_found' })
  })

  it('onlyIfAbsent upsert preserves an existing runtime row', async () => {
    const state = harness.setup()
    await upsert(state, pairInput({ runId: 'run-runtime' }))
    // A stale client copy (older run, already released) must not downgrade the row.
    await harness.call(
      'orchestration.mentoredPairUpsert',
      { pair: pairInput({ runId: 'run-stale', status: 'released' }), onlyIfAbsent: true },
      state.ctx
    )
    const listed = (await harness.call(
      'orchestration.mentoredPairList',
      { worktreeId: 'repo-1::/tmp/work' },
      state.ctx
    )) as { pairs: { runId: string; status: string }[] }
    expect(listed.pairs[0]).toMatchObject({ runId: 'run-runtime', status: 'active' })
  })

  it('rejects malformed params at the schema boundary', async () => {
    const state = harness.setup()
    await expect(
      harness.call(
        'orchestration.mentoredPairUpsert',
        { pair: { ...pairInput(), extra: true } },
        state.ctx
      )
    ).rejects.toThrow()
    await expect(
      harness.call(
        'orchestration.mentoredPairUpsert',
        { pair: pairInput({ worker: { ...pairInput().worker, handle: 'term_mentor' } }) },
        state.ctx
      )
    ).rejects.toThrow()
  })
})
