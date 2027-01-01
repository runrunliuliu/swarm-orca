import { describe, expect, it } from 'vitest'
import type { AgentCandidateConfig } from '../../shared/agent-quota-routing-types'
import type { AgentStatusIpcPayload } from '../../shared/agent-status-ipc-payload'
import { collectActiveAgentTerminals } from './agent-model-resolver'
import { verifyAutoEvolveInFlight } from './auto-evolve-in-flight'
import { findAgentStatusRowForHandle } from './auto-evolve-launches'
import {
  collectPoolActivityEvidence,
  type PoolActivityEvidence,
  type PoolActivityEvidenceDeps
} from './pool-activity-evidence'
import {
  MANUAL_IDLE_COOLDOWN_MS,
  MANUAL_INPUT_PENDING_MS,
  MANUAL_OUTPUT_QUIET_MS
} from './pool-admission'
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
    'still holds active or unanswerable unattributed rows (livePtyId=%s)',
    (livePtyId) => {
      const live = { ...historical, state: 'working' as const, paneKey: 'live-pane' }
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
    { state: 'working' as const, restoredUnconfirmed: true }
  ] as const)('keeps unobservable or active unattributed rows conservative with %o', (fields) => {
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
    ])('stays fail-closed for active rows when $name', ({ resolver }) => {
      const pools = collect([{ ...liveModelLessRow, state: 'working' as const }], {
        getCandidates: () => twoDevinPoolCandidates,
        modelResolver: resolver,
        getLivePtyIdForPaneKey: () => 'pty-1',
        getLastDrivingInputAt: () => null,
        getLastOutputAt: () => null
      })
      for (const id of ['flash', 'plan']) {
        expect(pools.get(id)?.evidenceAvailable).toBe(false)
      }
    })

    it('stays fail-closed for an active model-less restoredUnconfirmed row even when the resolver matches', () => {
      const row = { ...liveModelLessRow, state: 'working' as const, restoredUnconfirmed: true }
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

  describe('unattributed non-active vs active/unobservable rows (issue #787)', () => {
    const NOW = 1_800_000_000_000
    const INPUT_QUIET_WINDOW_MS = MANUAL_INPUT_PENDING_MS + MANUAL_IDLE_COOLDOWN_MS
    const OUTPUT_QUIET_WINDOW_MS = MANUAL_OUTPUT_QUIET_MS + MANUAL_IDLE_COOLDOWN_MS
    const inFlightLaunch = { clientMutationId: 'mut-1', terminalHandle: 'term-auto-1' }
    const attributedAutoRow: AgentStatusIpcPayload = {
      ...historical,
      paneKey: 'auto-pane',
      terminalHandle: inFlightLaunch.terminalHandle,
      state: 'working',
      model: 'swe-2-flash'
    }

    it.each([
      {
        name: 'waiting with null timestamps',
        state: 'waiting' as const,
        inputAt: null,
        outputAt: null
      },
      { name: 'done with null timestamps', state: 'done' as const, inputAt: null, outputAt: null },
      {
        name: 'done with timestamps past quiet window',
        state: 'done' as const,
        inputAt: NOW - INPUT_QUIET_WINDOW_MS,
        outputAt: NOW - OUTPUT_QUIET_WINDOW_MS
      },
      {
        name: 'restoredUnconfirmed done with stateStartedAt older than cooldown',
        state: 'done' as const,
        restoredUnconfirmed: true,
        stateStartedAt: NOW - MANUAL_IDLE_COOLDOWN_MS,
        receivedAt: NOW - MANUAL_IDLE_COOLDOWN_MS,
        inputAt: null,
        outputAt: null
      }
    ])(
      'skips quiet non-active unattributed local row ($name) and allows verifyAutoEvolveInFlight',
      ({ state, restoredUnconfirmed, stateStartedAt, receivedAt, inputAt, outputAt }) => {
        const unattributedRow: AgentStatusIpcPayload = {
          ...historical,
          paneKey: 'idle-unattributed-pane',
          state,
          ...(stateStartedAt !== undefined ? { stateStartedAt } : {}),
          ...(receivedAt !== undefined ? { receivedAt } : {}),
          ...(restoredUnconfirmed ? { restoredUnconfirmed: true } : {})
        }
        const activity = collectPoolActivityEvidence({
          getStatusRows: () => [attributedAutoRow, unattributedRow],
          getCandidates: () => twoDevinPoolCandidates,
          isAutoEvolveRow: (row) => row === attributedAutoRow,
          getLivePtyIdForPaneKey: (paneKey) => (paneKey === 'auto-pane' ? 'pty-auto' : 'pty-idle'),
          getLastDrivingInputAt: (ptyId) => (ptyId === 'pty-idle' ? inputAt : null),
          getLastOutputAt: (ptyId) => (ptyId === 'pty-idle' ? outputAt : null),
          now: NOW
        })
        expect(activity.poolsWithUnattributedRows.size).toBe(0)
        expect(activity.byPool.get('flash')?.evidenceAvailable).toBe(true)
        expect(activity.byPool.get('plan')).toBeUndefined()

        const verified = verifyAutoEvolveInFlight(
          { poolId: 'flash', launches: [inFlightLaunch] },
          activity,
          [
            {
              agent: 'devin',
              profile: 'swe-2-flash',
              connectionId: null,
              paneKey: 'auto-pane',
              terminalHandle: inFlightLaunch.terminalHandle
            }
          ],
          [inFlightLaunch.clientMutationId],
          twoDevinPoolCandidates,
          () => true
        )
        expect(verified).toEqual({ status: 'verified', launches: [inFlightLaunch] })
      }
    )

    it.each([
      { name: 'working state', state: 'working' as const, inputAt: null, outputAt: null },
      { name: 'blocked state', state: 'blocked' as const, inputAt: null, outputAt: null },
      {
        name: 'recent driving input within quiet window',
        state: 'waiting' as const,
        inputAt: NOW - INPUT_QUIET_WINDOW_MS + 1,
        outputAt: null
      },
      {
        name: 'recent output within quiet window',
        state: 'done' as const,
        inputAt: null,
        outputAt: NOW - OUTPUT_QUIET_WINDOW_MS + 1
      },
      {
        name: 'restoredUnconfirmed done with stateStartedAt within cooldown',
        state: 'done' as const,
        restoredUnconfirmed: true,
        stateStartedAt: NOW - MANUAL_IDLE_COOLDOWN_MS + 1,
        receivedAt: NOW - MANUAL_IDLE_COOLDOWN_MS + 1,
        inputAt: null,
        outputAt: null
      },
      {
        name: 'unattributed auto-evolve launch row even when idle and quiet',
        state: 'done' as const,
        autoEvolve: true,
        inputAt: null,
        outputAt: null
      }
    ])(
      'keeps active or recently active unattributed row fail-closed ($name)',
      ({
        state,
        restoredUnconfirmed,
        stateStartedAt,
        receivedAt,
        autoEvolve,
        inputAt,
        outputAt
      }) => {
        const unattributedRow: AgentStatusIpcPayload = {
          ...historical,
          paneKey: 'unattributed-pane',
          state,
          ...(stateStartedAt !== undefined ? { stateStartedAt } : {}),
          ...(receivedAt !== undefined ? { receivedAt } : {}),
          ...(restoredUnconfirmed ? { restoredUnconfirmed: true } : {})
        }
        const activity = collectPoolActivityEvidence({
          getStatusRows: () => [attributedAutoRow, unattributedRow],
          getCandidates: () => twoDevinPoolCandidates,
          isAutoEvolveRow: (row) =>
            row === attributedAutoRow || (autoEvolve === true && row === unattributedRow),
          getLivePtyIdForPaneKey: (paneKey) =>
            paneKey === 'auto-pane' ? 'pty-auto' : 'pty-unattributed',
          getLastDrivingInputAt: (ptyId) => (ptyId === 'pty-unattributed' ? inputAt : null),
          getLastOutputAt: (ptyId) => (ptyId === 'pty-unattributed' ? outputAt : null),
          now: NOW
        })
        expect(activity.poolsWithUnattributedRows).toEqual(new Set(['flash', 'plan']))
        expect(activity.byPool.get('flash')?.evidenceAvailable).toBe(false)
        expect(activity.byPool.get('plan')?.evidenceAvailable).toBe(false)

        const verified = verifyAutoEvolveInFlight(
          { poolId: 'flash', launches: [inFlightLaunch] },
          activity,
          [
            {
              agent: 'devin',
              profile: 'swe-2-flash',
              connectionId: null,
              paneKey: 'auto-pane',
              terminalHandle: inFlightLaunch.terminalHandle
            }
          ],
          [inFlightLaunch.clientMutationId],
          twoDevinPoolCandidates,
          () => true
        )
        expect(verified).toMatchObject({ status: 'failed', reason: 'pool_unattributed_rows' })
      }
    )

    it.each([
      {
        name: 'remote SSH terminal',
        row: { ...historical, paneKey: 'ssh-pane', state: 'done' as const, connectionId: 'ssh-1' },
        livePtyId: 'pty-ssh' as string | undefined,
        inputAt: null as number | null | undefined,
        outputAt: null as number | null | undefined
      },
      {
        name: 'structured-session terminal',
        row: {
          ...historical,
          paneKey: 'struct-pane',
          state: 'done' as const,
          structuredHost: 'owned' as const
        },
        livePtyId: 'pty-struct' as string | undefined,
        inputAt: null as number | null | undefined,
        outputAt: null as number | null | undefined
      },
      {
        name: 'unobservable livePtyId',
        row: { ...historical, paneKey: 'unknown-pty-pane', state: 'done' as const },
        livePtyId: undefined,
        inputAt: null as number | null | undefined,
        outputAt: null as number | null | undefined
      },
      {
        name: 'unobservable inputAt',
        row: { ...historical, paneKey: 'no-input-pane', state: 'done' as const },
        livePtyId: 'pty-no-input' as string | undefined,
        inputAt: undefined,
        outputAt: null as number | null | undefined
      },
      {
        name: 'unobservable outputAt',
        row: { ...historical, paneKey: 'no-output-pane', state: 'done' as const },
        livePtyId: 'pty-no-output' as string | undefined,
        inputAt: null as number | null | undefined,
        outputAt: undefined
      }
    ])(
      'keeps unobservable unattributed row fail-closed ($name)',
      ({ row, livePtyId, inputAt, outputAt }) => {
        const activity = collectPoolActivityEvidence({
          getStatusRows: () => [row],
          getCandidates: () => twoDevinPoolCandidates,
          getLivePtyIdForPaneKey: () => livePtyId,
          getLastDrivingInputAt: () => inputAt,
          getLastOutputAt: () => outputAt,
          now: NOW
        })
        expect(activity.poolsWithUnattributedRows).toEqual(new Set(['flash', 'plan']))
        for (const id of ['flash', 'plan']) {
          expect(activity.byPool.get(id)?.evidenceAvailable).toBe(false)
        }
      }
    )
  })

  describe('missing terminalHandle resolution from paneKey (issue #795)', () => {
    const inFlightLaunch = { clientMutationId: 'mut-1', terminalHandle: 'term-auto-1' }
    const httpHookRow: AgentStatusIpcPayload = {
      ...historical,
      paneKey: 'auto-pane',
      state: 'working',
      model: 'swe-2-flash'
    }

    it('resolves missing terminalHandle for live local HTTP-hook rows across evidence, isAutoEvolveRow, and active terminals', () => {
      const resolveHandle = (paneKey: string) =>
        paneKey === 'auto-pane' ? inFlightLaunch.terminalHandle : undefined
      const activity = collectPoolActivityEvidence({
        getStatusRows: () => [httpHookRow],
        getCandidates: () => twoDevinPoolCandidates,
        isAutoEvolveRow: (row) => row.terminalHandle === inFlightLaunch.terminalHandle,
        getLivePtyIdForPaneKey: (paneKey) => (paneKey === 'auto-pane' ? 'pty-auto' : null),
        getTerminalHandleForPaneKey: resolveHandle,
        getLastDrivingInputAt: () => null,
        getLastOutputAt: () => null
      })
      expect(activity.byPool.get('flash')).toEqual({
        evidenceAvailable: true,
        nonAutoAgentActive: false,
        ptyActivity: [{ inputAt: null, outputAt: null }]
      })
      expect(activity.livePtysByTerminalByPool?.get('flash')?.get(inFlightLaunch.terminalHandle)).toBe(
        'pty-auto'
      )

      const terminals = collectActiveAgentTerminals([httpHookRow], resolveHandle)
      expect(terminals[0]?.terminalHandle).toBe(inFlightLaunch.terminalHandle)
      expect(
        verifyAutoEvolveInFlight(
          { poolId: 'flash', launches: [inFlightLaunch] },
          activity,
          terminals,
          [inFlightLaunch.clientMutationId],
          twoDevinPoolCandidates,
          () => true
        )
      ).toEqual({ status: 'verified', launches: [inFlightLaunch] })
    })

    it.each([
      {
        name: 'remote SSH row',
        rows: [{ ...httpHookRow, connectionId: 'ssh-1' }],
        resolveHandle: () => inFlightLaunch.terminalHandle
      },
      {
        name: 'restoredUnconfirmed row',
        rows: [{ ...httpHookRow, restoredUnconfirmed: true }],
        resolveHandle: () => inFlightLaunch.terminalHandle
      },
      {
        name: 'unresolved terminalHandle',
        rows: [httpHookRow],
        resolveHandle: () => undefined
      },
      {
        name: 'unmanaged same-pool terminal alongside verified launch',
        rows: [httpHookRow, { ...httpHookRow, paneKey: 'manual-pane' }],
        resolveHandle: (paneKey: string) =>
          paneKey === 'auto-pane' ? inFlightLaunch.terminalHandle : 'term-manual'
      }
    ])('stays fail-closed when $name', ({ rows, resolveHandle }) => {
      const activity = collectPoolActivityEvidence({
        getStatusRows: () => rows,
        getCandidates: () => twoDevinPoolCandidates,
        isAutoEvolveRow: (row) => row.terminalHandle === inFlightLaunch.terminalHandle,
        getLivePtyIdForPaneKey: (paneKey) => `pty-${paneKey}`,
        getTerminalHandleForPaneKey: resolveHandle,
        getLastDrivingInputAt: () => null,
        getLastOutputAt: () => null
      })
      const terminals = collectActiveAgentTerminals(rows, resolveHandle)
      expect(
        verifyAutoEvolveInFlight(
          { poolId: 'flash', launches: [inFlightLaunch] },
          activity,
          terminals,
          [inFlightLaunch.clientMutationId],
          twoDevinPoolCandidates,
          () => true
        )
      ).toMatchObject({ status: 'failed' })
    })
  })
})

describe('verifyAutoEvolveInFlight failure reasons (issue #820)', () => {
  const launch = { clientMutationId: 'mut-1', terminalHandle: 'term-auto-1' }

  function activity(overrides: Partial<PoolActivityEvidence> = {}): PoolActivityEvidence {
    return {
      byPool: new Map([
        ['flash', { evidenceAvailable: true, nonAutoAgentActive: false, ptyActivity: [] }]
      ]),
      poolsWithUnattributedRows: new Set(),
      livePtysByTerminalByPool: new Map([
        ['flash', new Map([[launch.terminalHandle, 'pty-auto']])]
      ]),
      ...overrides
    }
  }

  function verify(
    evidence: PoolActivityEvidence | undefined,
    launches = [launch],
    reservations: (string | undefined)[] = [launch.clientMutationId],
    terminals: Parameters<typeof verifyAutoEvolveInFlight>[2] = [],
    verifyLaunch: Parameters<typeof verifyAutoEvolveInFlight>[5] = () => true
  ) {
    return verifyAutoEvolveInFlight(
      { poolId: 'flash', launches },
      evidence,
      terminals,
      reservations,
      twoDevinPoolCandidates,
      verifyLaunch
    )
  }

  it('verifies a healthy constraint', () => {
    expect(verify(activity())).toEqual({ status: 'verified', launches: [launch] })
  })

  it.each([
    { name: 'no activity evidence', evidence: undefined },
    {
      name: 'observation missing',
      evidence: activity({ byPool: new Map() })
    },
    {
      name: 'evidence unavailable',
      evidence: activity({
        byPool: new Map([
          ['flash', { evidenceAvailable: false, nonAutoAgentActive: false, ptyActivity: [] }]
        ])
      })
    },
    {
      name: 'no live PTY map for the pool',
      evidence: activity({ livePtysByTerminalByPool: new Map() })
    }
  ])('reports evidence_unavailable when $name', ({ evidence }) => {
    expect(verify(evidence)).toMatchObject({ status: 'failed', reason: 'evidence_unavailable' })
  })

  it('reports pool_unattributed_rows ahead of evidence_unavailable', () => {
    const evidence = activity({
      poolsWithUnattributedRows: new Set(['flash']),
      byPool: new Map([
        ['flash', { evidenceAvailable: false, nonAutoAgentActive: false, ptyActivity: [] }]
      ])
    })
    expect(verify(evidence)).toMatchObject({
      status: 'failed',
      reason: 'pool_unattributed_rows'
    })
  })

  it.each([
    { name: 'empty launches', launches: [] },
    {
      name: 'duplicate terminal handles',
      launches: [launch, { ...launch, clientMutationId: 'mut-2' }]
    },
    {
      name: 'duplicate client mutation ids',
      launches: [launch, { ...launch, terminalHandle: 'term-auto-2' }]
    }
  ])('reports launch_binding_invalid for $name', ({ launches }) => {
    expect(verify(activity(), launches)).toMatchObject({
      status: 'failed',
      reason: 'launch_binding_invalid'
    })
  })

  it.each([
    {
      name: 'handle absent from the live map',
      live: new Map<string, string | null>()
    },
    {
      name: 'handle maps to a dead PTY',
      live: new Map<string, string | null>([[launch.terminalHandle, null]])
    },
    {
      name: 'two launches share one PTY',
      live: new Map<string, string | null>([
        [launch.terminalHandle, 'pty-auto'],
        ['term-auto-2', 'pty-auto']
      ])
    }
  ])('reports launch_pty_missing for $name', ({ live }) => {
    const second = { clientMutationId: 'mut-2', terminalHandle: 'term-auto-2' }
    const launches = live.size > 1 ? [launch, second] : [launch]
    const evidence = activity({
      livePtysByTerminalByPool: new Map([['flash', live]])
    })
    const reservations = launches.map((entry) => entry.clientMutationId)
    const result = verify(evidence, launches, reservations)
    expect(result).toMatchObject({ status: 'failed', reason: 'launch_pty_missing' })
  })

  it('reports launch_not_verified when the launch identity check fails', () => {
    expect(verify(activity(), [launch], [launch.clientMutationId], [], () => false)).toEqual({
      status: 'failed',
      reason: 'launch_not_verified',
      detail: launch.terminalHandle
    })
  })

  it.each([
    { name: 'duplicate reservations', reservations: ['mut-1', 'mut-1'] },
    { name: 'reservation names an unknown mutation', reservations: ['other'] },
    { name: 'reservation missing a mutation id', reservations: [undefined] }
  ])('reports reservation_mismatch for $name', ({ reservations }) => {
    expect(verify(activity(), [launch], reservations)).toMatchObject({
      status: 'failed',
      reason: 'reservation_mismatch'
    })
  })

  it.each([
    {
      name: 'an extra attributed active terminal',
      terminal: {
        agent: 'devin',
        profile: 'swe-2-flash',
        connectionId: null,
        paneKey: 'pane-other',
        terminalHandle: 'term-other'
      }
    },
    {
      name: 'an unattributed active terminal of the same agent',
      terminal: {
        agent: 'devin',
        profile: 'unknown-model',
        connectionId: null,
        paneKey: 'pane-other',
        terminalHandle: 'term-other'
      }
    }
  ])('reports untracked_active_terminal for $name', ({ terminal }) => {
    expect(verify(activity(), [launch], [launch.clientMutationId], [terminal])).toMatchObject({
      status: 'failed',
      reason: 'untracked_active_terminal'
    })
  })

  it('still verifies when the done row survives only as a providerSessionOnly remnant', () => {
    // Issue #820: a finished turn dismissed in the UI leaves a resume-identity
    // row; the live PTY must keep its pool attribution and launch verification.
    const remnant: AgentStatusIpcPayload = {
      ...historical,
      paneKey: 'auto-pane',
      terminalHandle: launch.terminalHandle,
      providerSessionOnly: true,
      providerSession: { key: 'session_id', id: 'devin-session-1' },
      model: 'swe-2-flash'
    }
    const collected = collectPoolActivityEvidence({
      getStatusRows: () => [remnant],
      getCandidates: () => twoDevinPoolCandidates,
      isAutoEvolveRow: (row) => row.terminalHandle === launch.terminalHandle,
      getLivePtyIdForPaneKey: () => 'pty-auto',
      getLastDrivingInputAt: () => null,
      getLastOutputAt: () => null
    })
    expect(collected.livePtysByTerminalByPool?.get('flash')?.get(launch.terminalHandle)).toBe(
      'pty-auto'
    )
    const row = findAgentStatusRowForHandle([remnant], launch.terminalHandle, 'auto-pane')
    expect(row).toMatchObject({ agent: 'devin', model: 'swe-2-flash' })
    expect(verify(collected)).toEqual({ status: 'verified', launches: [launch] })
  })

  it('fails closed with evidence_unavailable when the status row is gone entirely', () => {
    // No row at all: the live PTY is unattributable, so verification cannot
    // prove the bound launch — the reason now names the gate instead of
    // returning a bare undefined.
    const collected = collectPoolActivityEvidence({
      getStatusRows: () => [],
      getCandidates: () => twoDevinPoolCandidates,
      getLivePtyIdForPaneKey: () => 'pty-auto',
      getLastDrivingInputAt: () => null,
      getLastOutputAt: () => null
    })
    expect(verify(collected)).toMatchObject({
      status: 'failed',
      reason: 'evidence_unavailable'
    })
  })
})
