import { beforeEach, describe, expect, it, vi } from 'vitest'

const callMock = vi.fn()
const getTerminalHandleMock = vi.hoisted(() => vi.fn())

vi.mock('../format', () => ({ printResult: vi.fn() }))
vi.mock('../selectors', () => ({ getTerminalHandle: getTerminalHandleMock }))

import { ORCHESTRATION_HANDLERS } from './orchestration'
import { RuntimeClient } from '../runtime-client'

describe('lightweight Run CLI handlers', () => {
  beforeEach(() => {
    callMock.mockReset()
    getTerminalHandleMock.mockReset()
    process.env.ORCA_TERMINAL_HANDLE = 'term_coord'
  })

  it('creates a Run with the resolved coordinator terminal', async () => {
    callMock.mockResolvedValue({
      result: { run: { id: 'run_1', objective: 'Coordinate work', consumer_generation: 1 } }
    })
    await ORCHESTRATION_HANDLERS['orchestration run-create']({
      flags: new Map<string, string | boolean>([
        ['objective', 'Coordinate work'],
        ['json', true]
      ]),
      client: { call: callMock },
      cwd: '/tmp/repo',
      json: true
    } as never)
    expect(callMock).toHaveBeenCalledWith('orchestration.runCreate', {
      objective: 'Coordinate work',
      from: 'term_coord'
    })
  })

  it('routes --grant to the granted RPC and refuses it without --strict-coordinator', async () => {
    const client = new RuntimeClient('/tmp/orca-grant-cli-unused')
    const call = vi.spyOn(client, 'call').mockResolvedValue({
      id: 'granted-create',
      ok: true,
      _meta: { runtimeId: 'runtime-test' },
      result: { run: { id: 'run_granted' }, coordinatorPolicy: 'strict-v1', effectsApplied: true }
    })
    await ORCHESTRATION_HANDLERS['orchestration run-create']({
      flags: new Map<string, string | boolean>([
        ['objective', 'Coordinate work'],
        ['strict-coordinator', true],
        ['grant', '2f6f2b0e-3a4c-4b6f-9a9f-1f0f9c3f5d21'],
        ['from', 'term_coord']
      ]),
      client,
      cwd: '/tmp/repo',
      json: true
    })
    expect(call).toHaveBeenCalledExactlyOnceWith('orchestration.runCreateGranted', {
      objective: 'Coordinate work',
      from: 'term_coord',
      grant: '2f6f2b0e-3a4c-4b6f-9a9f-1f0f9c3f5d21'
    })

    // A grant only covers a strict Run: accepting the flag on the plain path would mint an uncapped Run.
    const plain = new RuntimeClient('/tmp/orca-grant-cli-unused-2')
    const plainCall = vi.spyOn(plain, 'call')
    await expect(
      ORCHESTRATION_HANDLERS['orchestration run-create']({
        flags: new Map<string, string | boolean>([
          ['objective', 'Coordinate work'],
          ['grant', '2f6f2b0e-3a4c-4b6f-9a9f-1f0f9c3f5d21'],
          ['from', 'term_coord']
        ]),
        client: plain,
        cwd: '/tmp/repo',
        json: true
      })
    ).rejects.toThrow(/--grant requires --strict-coordinator/)
    expect(plainCall).not.toHaveBeenCalled()
  })

  it.each([false, true])(
    'uses the distinct strict RPC without downgrade (unsupported=%s)',
    async (unsupported) => {
      const client = new RuntimeClient('/tmp/orca-strict-cli-unused')
      const call = vi.spyOn(client, 'call')
      if (unsupported) {
        call.mockRejectedValue({ code: 'method_not_found' })
      } else {
        call.mockResolvedValue({
          id: 'strict-create',
          ok: true,
          _meta: { runtimeId: 'runtime-test' },
          result: { run: { id: 'run_strict' }, coordinatorPolicy: 'strict-v1' }
        })
      }
      const result = ORCHESTRATION_HANDLERS['orchestration run-create']({
        flags: new Map<string, string | boolean>([
          ['objective', 'Coordinate work'],
          ['strict-coordinator', true],
          ['from', 'term_coord']
        ]),
        client,
        cwd: '/tmp/repo',
        json: true
      })
      await (unsupported
        ? expect(result).rejects.toMatchObject({ code: 'method_not_found' })
        : result)
      expect(call).toHaveBeenCalledExactlyOnceWith('orchestration.runCreateStrict', {
        objective: 'Coordinate work',
        from: 'term_coord'
      })
    }
  )

  it('reuses the same explicit binding path for run-use and run-current', async () => {
    callMock
      .mockResolvedValueOnce({ result: { run: { id: 'run_1', objective: 'Work' } } })
      .mockResolvedValueOnce({ result: { run: { id: 'run_1', objective: 'Work' } } })
    await ORCHESTRATION_HANDLERS['orchestration run-use']({
      flags: new Map([
        ['id', 'run_1'],
        ['from', 'term_coord']
      ]),
      client: { call: callMock },
      cwd: '/tmp/repo',
      json: true
    } as never)
    await ORCHESTRATION_HANDLERS['orchestration run-current']({
      flags: new Map([['from', 'term_coord']]),
      client: { call: callMock },
      cwd: '/tmp/repo',
      json: true
    } as never)
    expect(callMock).toHaveBeenNthCalledWith(1, 'orchestration.runUse', {
      id: 'run_1',
      from: 'term_coord'
    })
    expect(callMock).toHaveBeenNthCalledWith(2, 'orchestration.runCurrent', {
      from: 'term_coord'
    })
  })

  it.each([false, true])(
    'retires only with an explicit generation and decision (unsupported=%s)',
    async (unsupported) => {
      const client = new RuntimeClient('/tmp/orca-strict-cli-unused')
      const call = vi.spyOn(client, 'call')
      if (unsupported) {
        call.mockRejectedValue({ code: 'method_not_found' })
      } else {
        call.mockResolvedValue({
          id: 'retire',
          ok: true,
          _meta: { runtimeId: 'runtime-test' },
          result: { runId: 'run_1' }
        })
      }
      const result = ORCHESTRATION_HANDLERS['orchestration run-retire-strict']({
        flags: new Map([
          ['run', 'run_1'],
          ['from', 'term_coord'],
          ['generation', '1'],
          ['decision', 'archive/reconciled.json'],
          ['accept-residuals', 'background surface kept for review']
        ]),
        client,
        cwd: '/tmp/repo',
        json: true
      })
      await (unsupported
        ? expect(result).rejects.toMatchObject({ code: 'method_not_found' })
        : result)
      expect(call).toHaveBeenCalledExactlyOnceWith('orchestration.runRetireStrict', {
        run: 'run_1',
        from: 'term_coord',
        generation: 1,
        decision: 'archive/reconciled.json',
        acceptResiduals: 'background surface kept for review'
      })
    }
  )

  it('passes Run pagination flags to the runtime', async () => {
    callMock.mockResolvedValue({
      result: { runs: [], nextCursor: null }
    })

    await ORCHESTRATION_HANDLERS['orchestration run-list']({
      flags: new Map([
        ['limit', '25'],
        ['cursor', 'next-page']
      ]),
      client: { call: callMock },
      json: true
    } as never)

    expect(callMock).toHaveBeenCalledWith('orchestration.runList', {
      limit: 25,
      cursor: 'next-page'
    })
  })

  it('opts into bounded Run pagination by default', async () => {
    callMock.mockResolvedValue({ result: { runs: [], nextCursor: null } })

    await ORCHESTRATION_HANDLERS['orchestration run-list']({
      flags: new Map(),
      client: { call: callMock },
      json: true
    } as never)

    expect(callMock).toHaveBeenCalledWith('orchestration.runList', {
      limit: 100,
      cursor: undefined
    })
  })

  it('passes explicit legacy takeover only when requested', async () => {
    callMock.mockResolvedValue({
      result: { run: { id: 'run_adopted', objective: 'Recovered work' } }
    })
    await ORCHESTRATION_HANDLERS['orchestration run-use']({
      flags: new Map<string, string | boolean>([
        ['id', 'run_adopted'],
        ['from', 'term_current'],
        ['takeover-legacy', true]
      ]),
      client: { call: callMock },
      cwd: '/tmp/repo',
      json: true
    } as never)

    expect(callMock).toHaveBeenCalledWith('orchestration.runUse', {
      id: 'run_adopted',
      from: 'term_current',
      takeoverLegacy: true
    })
  })
})

describe('orchestration reset CLI handler', () => {
  beforeEach(() => {
    callMock.mockReset().mockResolvedValue({ result: { reset: 'all' } })
  })
  const invoke = (flags: Map<string, string | boolean>) =>
    ORCHESTRATION_HANDLERS['orchestration reset']({
      flags,
      client: { call: callMock },
      json: true
    } as never)

  it('rejects a bare reset before calling the runtime', async () => {
    await expect(invoke(new Map())).rejects.toMatchObject({
      code: 'invalid_argument',
      message: 'Choose exactly one reset scope: --all, --tasks, or --messages.'
    })
    expect(callMock).not.toHaveBeenCalled()
  })

  it('sends only the tasks scope for --tasks', async () => {
    await invoke(new Map([['tasks', true]]))
    expect(callMock).toHaveBeenCalledWith('orchestration.reset', {
      all: undefined,
      tasks: true,
      messages: undefined
    })
  })

  it('sends only the all scope for --all', async () => {
    await invoke(new Map([['all', true]]))
    expect(callMock).toHaveBeenCalledWith('orchestration.reset', {
      all: true,
      tasks: undefined,
      messages: undefined
    })
  })

  it.each([
    new Map<string, string | boolean>([
      ['tasks', true],
      ['messages', true]
    ]),
    new Map<string, string | boolean>([
      ['all', true],
      ['tasks', true]
    ])
  ])('rejects multiple reset scopes before calling the runtime', async (flags) => {
    await expect(invoke(flags)).rejects.toMatchObject({ code: 'invalid_argument' })
    expect(callMock).not.toHaveBeenCalled()
  })
})
