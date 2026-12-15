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
    getPaneLiveness: () => ({ presence: 'absent' }),
    getLastDrivingInputAt: () => undefined,
    ...overrides
  }).byPool
}

describe('collectPoolActivityEvidence', () => {
  it('ignores detached history while retaining input from a done terminal with a handle', () => {
    const attached = { ...historical, paneKey: 'stale-key', terminalHandle: 'term-live' }
    const pools = collect([historical, attached], {
      getLastDrivingInputAt: (row) => (row.terminalHandle === 'term-live' ? 500 : undefined)
    })
    expect(pools.get('a')).toEqual({
      evidenceAvailable: true,
      nonAutoAgentActive: false,
      lastManualInputAt: 500
    })
  })

  it.each([
    { presence: 'live' },
    { presence: 'unconfirmed', reason: 'tab_without_live_pty' },
    { presence: 'unknown' }
  ] as const)('requires input evidence for a $presence pane', (liveness) => {
    const pools = collect([historical], { getPaneLiveness: () => liveness })
    expect(pools.get('a')?.evidenceAvailable).toBe(false)
  })

  it('stays conservative when no pane liveness probe is supplied', () => {
    const pools = collect([historical], { getPaneLiveness: undefined })
    expect(pools.get('a')?.evidenceAvailable).toBe(false)
  })

  it.each([
    { connectionId: 'ssh' },
    { state: 'waiting' },
    { terminalHandle: 'term-live' },
    { structuredHost: 'owned' as const },
    { restoredUnconfirmed: true }
  ] as const)('keeps unobservable rows conservative with %o', (fields) => {
    const pools = collect([historical, { ...historical, ...fields }], {
      hasTerminalHandleBinding: () => true
    })
    expect(pools.get('a')?.evidenceAvailable).toBe(false)
  })

  it('holds all plausible pools when history lacks a model', () => {
    const pools = collect([historical], {
      getCandidates: () => [
        candidate,
        { ...candidate, candidateId: 'devin:b', profile: 'b', poolId: 'b' }
      ]
    })
    for (const id of ['a', 'b']) {
      expect(pools.get(id)?.evidenceAvailable).toBe(false)
    }
  })

  it('retains active manual agents alongside detached history', () => {
    const working = { ...historical, state: 'working' as const, terminalHandle: 'term-live' }
    const pools = collect([working, historical], {
      getLastDrivingInputAt: (row) => (row.terminalHandle ? null : undefined)
    })
    expect(pools.get('a')).toMatchObject({ evidenceAvailable: true, nonAutoAgentActive: true })
  })
})
