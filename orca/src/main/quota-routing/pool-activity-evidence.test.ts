import { describe, expect, it } from 'vitest'
import type { AgentCandidateConfig } from '../../shared/agent-quota-routing-types'
import type { AgentStatusIpcPayload } from '../../shared/agent-status-ipc-payload'
import {
  collectPoolActivityEvidence,
  type PoolActivityEvidenceDeps
} from './pool-activity-evidence'
import type { PoolModelResolver } from './pool-terminal-attribution'

const candidate: AgentCandidateConfig = {
  candidateId: 'devin:a',
  agent: 'devin',
  profile: 'a',
  poolId: 'a',
  enabled: true,
  allowedTaskTiers: ['standard'],
  taskAffinity: {}
}

const twoPoolCandidates: AgentCandidateConfig[] = [
  candidate,
  { ...candidate, candidateId: 'devin:b', profile: 'b', poolId: 'b' }
]

const twoDevinPoolCandidates: AgentCandidateConfig[] = [
  { ...candidate, candidateId: 'devin:flash', profile: 'swe-2-flash', poolId: 'flash' },
  { ...candidate, candidateId: 'devin:plan', profile: 'devin-code-plan', poolId: 'plan' }
]

const historical: AgentStatusIpcPayload = {
  paneKey: 'old-pane',
  connectionId: null,
  agentType: 'devin',
  state: 'done',
  prompt: '',
  receivedAt: 1000,
  stateStartedAt: 1000
}

function collect(rows: AgentStatusIpcPayload[], overrides: Partial<PoolActivityEvidenceDeps> = {}) {
  return collectPoolActivityEvidence({
    getStatusRows: () => rows,
    getCandidates: () => [candidate],
    getLivePtyIdForPaneKey: () => null,
    getLastDrivingInputAt: () => undefined,
    getLastOutputAt: () => null,
    ...overrides
  }).byPool
}

describe('collectPoolActivityEvidence', () => {
  it('pairs timestamps by live PTY, including on auto-evolve rows', () => {
    // GUI restart takeover: the hydrated done row has no terminalHandle, but its
    // paneKey still resolves to the surviving daemon PTY.
    const hydrated = { ...historical, paneKey: 'live-pane' }
    const auto = { ...historical, paneKey: 'auto-pane', state: 'working' as const }
    const pools = collect([hydrated, auto], {
      isAutoEvolveRow: (row) => row === auto,
      getLivePtyIdForPaneKey: (paneKey) => (paneKey === 'live-pane' ? 'pty-1' : 'pty-2'),
      getLastDrivingInputAt: (ptyId) => (ptyId === 'pty-1' ? 500 : 300),
      getLastOutputAt: (ptyId) => (ptyId === 'pty-1' ? null : 400)
    })
    expect(pools.get('a')).toEqual({
      evidenceAvailable: true,
      nonAutoAgentActive: false,
      ptyActivity: [
        { inputAt: 500, outputAt: null },
        { inputAt: 300, outputAt: 400 }
      ]
    })
  })

  it.each([
    { getLastDrivingInputAt: () => undefined, getLastOutputAt: () => 600 },
    { getLastDrivingInputAt: () => 500, getLastOutputAt: () => undefined }
  ])('holds when either live PTY timestamp is unobservable', (readers) => {
    const pools = collect([historical], { getLivePtyIdForPaneKey: () => 'pty-1', ...readers })
    expect(pools.get('a')?.evidenceAvailable).toBe(false)
  })

  it('treats rows whose pane has no live PTY as history, archived worktree included', () => {
    // No byPool entry at all: the aggregator reads an absent pool as quiet.
    const pools = collect([historical, { ...historical, paneKey: 'archived-pane' }])
    expect(pools.get('a')).toBeUndefined()
  })

  it('skips dead rows before attribution, so they cannot poison pools', () => {
    // Model-less dead done row across two pools of one agent: history, not
    // unattributed evidence — neither pool is held.
    const pools = collect([historical], { getCandidates: () => twoPoolCandidates })
    expect(pools.get('a')).toBeUndefined()
    expect(pools.get('b')).toBeUndefined()
    // A hydrated working row is restoredUnconfirmed; on a dead pane it is
    // still just history.
    const stale = { ...historical, state: 'working' as const, restoredUnconfirmed: true }
    expect(collect([stale]).get('a')).toBeUndefined()
  })

  it.each(['pty-1', undefined] as const)(
    'still holds unattributed live or unanswerable rows (livePtyId=%s)',
    (livePtyId) => {
      const live = { ...historical, paneKey: 'live-pane' }
      const pools = collect([live], {
        getCandidates: () => twoPoolCandidates,
        getLivePtyIdForPaneKey: () => livePtyId,
        getLastDrivingInputAt: () => null
      })
      for (const id of ['a', 'b']) {
        expect(pools.get(id)?.evidenceAvailable).toBe(false)
      }
    }
  )

  it('keeps restoredUnconfirmed rows conservative while their pane is live', () => {
    const row = {
      ...historical,
      state: 'working' as const,
      restoredUnconfirmed: true,
      paneKey: 'live-pane'
    }
    const pools = collect([row], {
      getLivePtyIdForPaneKey: () => 'pty-1',
      getLastDrivingInputAt: () => null
    })
    expect(pools.get('a')?.evidenceAvailable).toBe(false)
  })

  it('still observes input for an archived worktree that kept a live PTY', () => {
    const live = { ...historical, paneKey: 'archived-but-live' }
    const pools = collect([live], {
      getLivePtyIdForPaneKey: () => 'pty-1',
      getLastDrivingInputAt: () => null
    })
    expect(pools.get('a')).toMatchObject({ evidenceAvailable: true })
    const unobservable = collect([live], {
      getLivePtyIdForPaneKey: () => 'pty-1',
      getLastDrivingInputAt: () => undefined
    })
    expect(unobservable.get('a')?.evidenceAvailable).toBe(false)
  })

  it('stays conservative when the live-PTY registry cannot answer', () => {
    const pools = collect([historical], { getLivePtyIdForPaneKey: () => undefined })
    expect(pools.get('a')?.evidenceAvailable).toBe(false)
    const noProbe = collect([historical], { getLivePtyIdForPaneKey: undefined })
    expect(noProbe.get('a')?.evidenceAvailable).toBe(false)
  })

  it.each([
    { connectionId: 'ssh' },
    { structuredHost: 'owned' as const },
    { restoredUnconfirmed: true }
  ] as const)('keeps unobservable rows conservative with %o', (fields) => {
    const pools = collect([historical, { ...historical, ...fields }], {
      getLivePtyIdForPaneKey: () => 'pty-1',
      getLastDrivingInputAt: () => null
    })
    expect(pools.get('a')?.evidenceAvailable).toBe(false)
  })

  it("does not count a dead pane's stale active row as manual activity", () => {
    const stale = { ...historical, state: 'working' as const }
    expect(collect([stale]).get('a')).toBeUndefined()
  })

  it.each(['working', 'blocked'] as const)('counts a live non-auto %s agent as active', (state) => {
    const live = { ...historical, state, paneKey: 'live-pane' }
    const pools = collect([live, historical], {
      getLivePtyIdForPaneKey: (paneKey) => (paneKey === 'live-pane' ? 'pty-1' : null),
      getLastDrivingInputAt: () => null
    })
    expect(pools.get('a')).toMatchObject({ evidenceAvailable: true, nonAutoAgentActive: true })
  })

  describe('model-less rows on a multi-pool agent', () => {
    // Devin hooks never carry `model`; attribution must come from the resolver.
    const liveModelLessRow = { ...historical, paneKey: 'live-pane' }
    const poolsWithResolver = (modelResolver: PoolModelResolver | undefined) =>
      collect([liveModelLessRow], {
        getCandidates: () => twoDevinPoolCandidates,
        modelResolver,
        getLivePtyIdForPaneKey: () => 'pty-1',
        getLastDrivingInputAt: () => null,
        getLastOutputAt: () => null
      })

    it.each([
      {
        name: 'an exact model match',
        resolver: {
          resolveTerminalModel: () => 'swe-2-flash',
          resolveModelFamily: () => null
        }
      },
      {
        name: 'a variant resolved through its family',
        resolver: {
          resolveTerminalModel: () => 'swe-2-flash-medium',
          resolveModelFamily: (model: string) =>
            model === 'swe-2-flash-medium' ? 'swe-2-flash' : null
        }
      }
    ])('attributes the row via $name', ({ resolver }) => {
      const pools = poolsWithResolver(resolver)
      expect(pools.get('flash')?.evidenceAvailable).toBe(true)
      // The sibling pool is quiet by observation, not held by the row.
      expect(pools.get('plan')).toBeUndefined()
    })

    it.each([
      { name: 'no resolver is wired', resolver: undefined },
      {
        name: 'the resolver finds no model',
        resolver: { resolveTerminalModel: () => null, resolveModelFamily: () => null }
      },
      {
        name: 'the resolved model matches no pool',
        resolver: {
          resolveTerminalModel: () => 'unknown-model',
          resolveModelFamily: () => null
        }
      },
      {
        name: 'the resolved family matches no pool',
        resolver: {
          resolveTerminalModel: () => 'swe-2-flash-medium',
          resolveModelFamily: () => 'unmapped-family'
        }
      }
    ])('stays fail-closed when $name', ({ resolver }) => {
      const pools = poolsWithResolver(resolver)
      for (const id of ['flash', 'plan']) {
        expect(pools.get(id)?.evidenceAvailable).toBe(false)
      }
    })

    it('stays fail-closed for a model-less restoredUnconfirmed row even when the resolver matches', () => {
      const row = { ...liveModelLessRow, restoredUnconfirmed: true }
      const pools = collect([row], {
        getCandidates: () => twoDevinPoolCandidates,
        modelResolver: {
          resolveTerminalModel: () => 'swe-2-flash',
          resolveModelFamily: () => null
        },
        getLivePtyIdForPaneKey: () => 'pty-1',
        getLastDrivingInputAt: () => null,
        getLastOutputAt: () => null
      })
      for (const id of ['flash', 'plan']) {
        expect(pools.get(id)?.evidenceAvailable).toBe(false)
      }
    })
  })
})
