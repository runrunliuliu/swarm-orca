import { describe, expect, it } from 'vitest'
import type { AgentCandidateConfig } from '../../shared/agent-quota-routing-types'
import type { AgentStatusIpcPayload } from '../../shared/agent-status-ipc-payload'
import {
  collectPoolActivityEvidence,
  type PoolActivityEvidenceDeps
} from './pool-activity-evidence'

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
    ...overrides
  }).byPool
}

describe('collectPoolActivityEvidence', () => {
  it('reads driving input through the live PTY, not the stripped terminalHandle', () => {
    // GUI restart takeover: the hydrated done row has no terminalHandle, but its
    // paneKey still resolves to the surviving daemon PTY.
    const hydrated = { ...historical, paneKey: 'live-pane' }
    const pools = collect([hydrated], {
      getLivePtyIdForPaneKey: (paneKey) => (paneKey === 'live-pane' ? 'pty-1' : null),
      getLastDrivingInputAt: (ptyId) => (ptyId === 'pty-1' ? 500 : undefined)
    })
    expect(pools.get('a')).toEqual({
      evidenceAvailable: true,
      nonAutoAgentActive: false,
      lastManualInputAt: 500
    })
  })

  it('holds the pool when a live PTY has no observable input facts', () => {
    const live = { ...historical, paneKey: 'live-pane' }
    const pools = collect([live], {
      getLivePtyIdForPaneKey: () => 'pty-1',
      getLastDrivingInputAt: () => undefined
    })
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

  it('retains active manual agents on live panes alongside dead history', () => {
    const working = { ...historical, state: 'working' as const, paneKey: 'live-pane' }
    const pools = collect([working, historical], {
      getLivePtyIdForPaneKey: (paneKey) => (paneKey === 'live-pane' ? 'pty-1' : null),
      getLastDrivingInputAt: () => null
    })
    expect(pools.get('a')).toMatchObject({ evidenceAvailable: true, nonAutoAgentActive: true })
  })
})
