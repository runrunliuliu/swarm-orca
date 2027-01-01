import { describe, expect, it, vi } from 'vitest'
import type { AgentCandidateConfig } from '../../shared/agent-quota-routing-types'
import type { AgentStatusIpcPayload } from '../../shared/agent-status-ipc-payload'
import type { DevinSessionIndex } from '../devin-usage/devin-session-index'
import {
  collectActiveAgentTerminals,
  collectModelResolverTerminals,
  DevinAgentModelResolver
} from './agent-model-resolver'
import type { ActiveAgentTerminal } from './pool-state-aggregator'

const DEVIN_CANDIDATES: AgentCandidateConfig[] = [
  {
    candidateId: 'devin:free-flash',
    agent: 'devin',
    profile: 'swe-2-flash',
    poolId: 'devin_free',
    enabled: true,
    allowedTaskTiers: ['standard'],
    taskAffinity: { standard: 80 }
  }
]

const NEEDY_TERMINAL: ActiveAgentTerminal = {
  agent: 'devin',
  providerSessionId: 'shade-aries',
  connectionId: null
}

function sessionIndex(entries: Record<string, string | null>): DevinSessionIndex {
  return new Map(
    Object.entries(entries).map(([id, model]) => [
      id,
      { workingDirectory: null, model, createdAtSeconds: null }
    ])
  )
}

function makeResolver(overrides: {
  index?: DevinSessionIndex | Error
  catalog?: ReadonlyMap<string, string> | null
  now?: () => number
  prepareTimeoutMs?: number
}) {
  const readSessionIndex = vi.fn(() => {
    if (overrides.index instanceof Error) {
      throw overrides.index
    }
    return overrides.index ?? sessionIndex({})
  })
  const probeModelCatalog = vi.fn(async () => overrides.catalog ?? null)
  const resolver = new DevinAgentModelResolver({
    cliRoot: '/nonexistent-devin-root',
    readSessionIndex,
    probeModelCatalog,
    now: overrides.now,
    prepareTimeoutMs: overrides.prepareTimeoutMs
  })
  return { resolver, readSessionIndex, probeModelCatalog }
}

describe('collectActiveAgentTerminals', () => {
  function row(overrides: Partial<AgentStatusIpcPayload>): AgentStatusIpcPayload {
    return {
      state: 'working',
      prompt: '',
      paneKey: 'tab:leaf',
      connectionId: null,
      receivedAt: 1,
      stateStartedAt: 1,
      ...overrides
    }
  }

  it('keeps working/blocked rows with agentType and carries session facts', () => {
    const rows = [
      row({ agentType: 'devin', providerSession: { key: 'session_id', id: 'shade-aries' } }),
      row({
        agentType: 'codex',
        model: 'gpt-6.2-sol',
        state: 'blocked',
        terminalHandle: 'term_test'
      }),
      row({ agentType: 'claude', state: 'done' }),
      row({ state: 'working' }),
      row({ agentType: 'devin', restoredUnconfirmed: true })
    ]
    expect(collectActiveAgentTerminals(rows)).toEqual([
      {
        agent: 'devin',
        profile: null,
        providerSessionId: 'shade-aries',
        paneKey: 'tab:leaf',
        terminalHandle: null,
        connectionId: null
      },
      {
        agent: 'codex',
        profile: 'gpt-6.2-sol',
        providerSessionId: null,
        connectionId: null,
        paneKey: 'tab:leaf',
        terminalHandle: 'term_test'
      },
      {
        agent: 'devin',
        profile: null,
        providerSessionId: null,
        connectionId: null,
        paneKey: 'tab:leaf',
        terminalHandle: null,
        restoredUnconfirmed: true
      }
    ])
  })
})

describe('collectModelResolverTerminals', () => {
  function row(overrides: Partial<AgentStatusIpcPayload>): AgentStatusIpcPayload {
    return {
      state: 'done',
      prompt: '',
      paneKey: 'tab:leaf',
      connectionId: null,
      receivedAt: 1,
      stateStartedAt: 1,
      ...overrides
    }
  }

  it('keeps every online state, including done idle rows in-flight counting drops', () => {
    const rows = [
      row({ agentType: 'devin', providerSession: { key: 'session_id', id: 'shade-aries' } }),
      row({ agentType: 'codex', model: 'gpt-6.2-sol', state: 'working' }),
      row({ state: 'done' })
    ]
    expect(collectModelResolverTerminals(rows)).toEqual([
      {
        agent: 'devin',
        profile: null,
        providerSessionId: 'shade-aries',
        connectionId: null,
        paneKey: 'tab:leaf',
        terminalHandle: null
      },
      {
        agent: 'codex',
        profile: 'gpt-6.2-sol',
        providerSessionId: null,
        connectionId: null,
        paneKey: 'tab:leaf',
        terminalHandle: null
      }
    ])
  })

  it('skips only local pane rows whose PTY is positively dead', () => {
    const rows = [
      row({ agentType: 'devin', paneKey: 'dead-pane' }),
      row({ agentType: 'devin', paneKey: 'live-pane' }),
      row({ agentType: 'devin', paneKey: 'unknown-pane' }),
      row({ agentType: 'devin', paneKey: 'ssh-pane', connectionId: 'ssh-1' }),
      row({
        agentType: 'devin',
        paneKey: 'structured-pane',
        structuredHost: 'owned'
      })
    ]
    const liveness = (paneKey: string) =>
      paneKey === 'dead-pane' ? null : paneKey === 'live-pane' ? 'pty-1' : undefined
    const terminals = collectModelResolverTerminals(rows, liveness)
    expect(terminals.map((terminal) => terminal.paneKey)).toEqual([
      'live-pane',
      'unknown-pane',
      'ssh-pane',
      'structured-pane'
    ])
  })
})

describe('DevinAgentModelResolver', () => {
  it('joins providerSession.id to sessions.db model and maps variant to family', async () => {
    const { resolver, readSessionIndex, probeModelCatalog } = makeResolver({
      index: sessionIndex({ 'shade-aries': 'swe-2-flash-medium' }),
      catalog: new Map([['swe-2-flash-medium', 'swe-2-flash']])
    })

    await resolver.prepare([NEEDY_TERMINAL], DEVIN_CANDIDATES)

    expect(readSessionIndex).toHaveBeenCalledTimes(1)
    expect(probeModelCatalog).toHaveBeenCalledTimes(1)
    expect(resolver.resolveTerminalModel(NEEDY_TERMINAL)).toBe('swe-2-flash-medium')
    expect(resolver.resolveModelFamily('swe-2-flash-medium')).toBe('swe-2-flash')
  })

  it('skips the catalog probe when the variant already exact-matches a candidate', async () => {
    const exactCandidates: AgentCandidateConfig[] = [
      {
        candidateId: 'devin:variant',
        agent: 'devin',
        profile: 'swe-2-flash-medium',
        poolId: 'devin_free',
        enabled: true,
        allowedTaskTiers: ['standard'],
        taskAffinity: { standard: 80 }
      }
    ]
    const { resolver, probeModelCatalog } = makeResolver({
      index: sessionIndex({ 'shade-aries': 'swe-2-flash-medium' }),
      catalog: new Map([['swe-2-flash-medium', 'swe-2-flash']])
    })

    await resolver.prepare([NEEDY_TERMINAL], exactCandidates)

    expect(probeModelCatalog).not.toHaveBeenCalled()
    expect(resolver.resolveModelFamily('swe-2-flash-medium')).toBeNull()
  })

  it('does not refresh anything when no live local devin row needs a model', async () => {
    const { resolver, readSessionIndex, probeModelCatalog } = makeResolver({
      index: sessionIndex({ 'shade-aries': 'swe-2-flash-medium' })
    })
    const skipped: ActiveAgentTerminal[] = [
      { agent: 'devin', providerSessionId: 'shade-aries', connectionId: 'ssh-1' },
      {
        agent: 'devin',
        providerSessionId: 'shade-aries',
        connectionId: null,
        restoredUnconfirmed: true
      },
      {
        agent: 'devin',
        profile: 'swe-2-flash',
        providerSessionId: 'shade-aries',
        connectionId: null
      },
      { agent: 'codex', providerSessionId: 'abc', connectionId: null }
    ]

    await resolver.prepare(skipped, DEVIN_CANDIDATES)

    expect(readSessionIndex).not.toHaveBeenCalled()
    expect(probeModelCatalog).not.toHaveBeenCalled()
    for (const terminal of skipped) {
      expect(resolver.resolveTerminalModel(terminal)).toBeNull()
    }
  })

  it('backs off instead of re-reading a missing or locked sessions.db', async () => {
    let now = 1_000_000
    const { resolver, readSessionIndex } = makeResolver({
      index: new Error('SQLITE_BUSY'),
      now: () => now
    })

    await resolver.prepare([NEEDY_TERMINAL], DEVIN_CANDIDATES)
    now += 1_000
    await resolver.prepare([NEEDY_TERMINAL], DEVIN_CANDIDATES)

    expect(readSessionIndex).toHaveBeenCalledTimes(1)
    expect(resolver.resolveTerminalModel(NEEDY_TERMINAL)).toBeNull()
  })

  it('merges concurrent prepares into one index refresh', async () => {
    const readSessionIndex = vi.fn(() => sessionIndex({ 'shade-aries': 'swe-2-flash-medium' }))
    const probeModelCatalog = vi.fn(async () => new Map([['swe-2-flash-medium', 'swe-2-flash']]))
    const resolver = new DevinAgentModelResolver({
      cliRoot: '/nonexistent-devin-root',
      readSessionIndex,
      probeModelCatalog
    })

    await Promise.all([
      resolver.prepare([NEEDY_TERMINAL], DEVIN_CANDIDATES),
      resolver.prepare([NEEDY_TERMINAL], DEVIN_CANDIDATES)
    ])

    expect(readSessionIndex).toHaveBeenCalledTimes(1)
    expect(probeModelCatalog).toHaveBeenCalledTimes(1)
    expect(resolver.resolveTerminalModel(NEEDY_TERMINAL)).toBe('swe-2-flash-medium')
  })

  it('returns within prepareTimeoutMs even when the catalog probe hangs', async () => {
    const hanging = new DevinAgentModelResolver({
      cliRoot: '/nonexistent-devin-root',
      readSessionIndex: () => sessionIndex({ 'shade-aries': 'swe-2-flash-medium' }),
      probeModelCatalog: () => new Promise(() => {}),
      prepareTimeoutMs: 30
    })

    const started = Date.now()
    await hanging.prepare([NEEDY_TERMINAL], DEVIN_CANDIDATES)
    expect(Date.now() - started).toBeLessThan(2_000)
    // The hung probe stays in flight; the index still resolved the model.
    expect(hanging.resolveTerminalModel(NEEDY_TERMINAL)).toBe('swe-2-flash-medium')
  })
})

describe('DevinAgentModelResolver launch-window evidence (issue #857)', () => {
  const WORKSPACE = '/orca/workspaces/swarm-orca/issue-857-launch'
  const LAUNCH_AT_MS = 1_800_000_000_000
  const WINDOW = {
    workingDirectory: WORKSPACE,
    notBeforeMs: LAUNCH_AT_MS,
    nowMs: LAUNCH_AT_MS + 120_000
  }

  function windowIndex(
    entries: [string, { dir?: string | null; at?: number | null; model?: string | null }][]
  ): DevinSessionIndex {
    return new Map(
      entries.map(([id, row]) => [
        id,
        {
          workingDirectory: row.dir === undefined ? WORKSPACE : row.dir,
          model: row.model === undefined ? 'swe-2-flash-medium' : row.model,
          createdAtSeconds: row.at === undefined ? LAUNCH_AT_MS / 1000 : row.at
        }
      ])
    )
  }

  function resolverFor(index: DevinSessionIndex) {
    return makeResolver({ index }).resolver
  }

  it('names the model from the one session this workspace and start time identify', async () => {
    const resolver = resolverFor(windowIndex([['sess-1', {}]]))
    await resolver.prepareLaunchWindow()
    expect(resolver.resolveLaunchSessionModel(WINDOW)).toBe('swe-2-flash-medium')
  })

  it('accepts a session created in the same second as the launch', async () => {
    const resolver = resolverFor(
      windowIndex([['sess-1', { at: Math.floor(LAUNCH_AT_MS / 1000) }]])
    )
    await resolver.prepareLaunchWindow()
    expect(resolver.resolveLaunchSessionModel(WINDOW)).toBe('swe-2-flash-medium')
  })

  const unresolved: [string, DevinSessionIndex][] = [
    ['a session older than the launch', windowIndex([['sess-1', { at: LAUNCH_AT_MS / 1000 - 1 }]])],
    ['two sessions in the same workspace window', windowIndex([['a', {}], ['b', {}]])],
    ['a session bound to another workspace', windowIndex([['sess-1', { dir: '/other/repo' }]])],
    ['the only session carrying no model', windowIndex([['sess-1', { model: null }]])],
    ['a session with no created_at', windowIndex([['sess-1', { at: null }]])],
    [
      'a session created after the poll',
      windowIndex([['sess-1', { at: LAUNCH_AT_MS / 1000 + 600 }]])
    ]
  ]

  it.each(unresolved)('stays unresolved for %s', async (_label, index) => {
    const resolver = resolverFor(index)
    await resolver.prepareLaunchWindow()
    expect(resolver.resolveLaunchSessionModel(WINDOW)).toBeNull()
  })

  it('matches the workspace path after normalization, not by string equality', async () => {
    const resolver = resolverFor(
      windowIndex([['sess-1', { dir: `${WORKSPACE}/./nested/..` }]])
    )
    await resolver.prepareLaunchWindow()
    expect(resolver.resolveLaunchSessionModel(WINDOW)).toBe('swe-2-flash-medium')
    expect(
      resolver.resolveLaunchSessionModel({
        ...WINDOW,
        workingDirectory: `${WORKSPACE}/`
      })
    ).toBe('swe-2-flash-medium')
  })

  it('answers null while the session index was never warmed', () => {
    const resolver = resolverFor(windowIndex([['sess-1', {}]]))
    expect(resolver.resolveLaunchSessionModel(WINDOW)).toBeNull()
  })

  it('reads sessions.db once for a cold window and reuses it afterwards', async () => {
    const { resolver, readSessionIndex } = makeResolver({ index: windowIndex([['sess-1', {}]]) })
    await resolver.prepareLaunchWindow()
    await resolver.prepareLaunchWindow()
    expect(readSessionIndex).toHaveBeenCalledTimes(1)
  })
})
