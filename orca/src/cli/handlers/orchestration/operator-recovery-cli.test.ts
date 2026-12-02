import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const callMock = vi.fn()
const originalExitCode = process.exitCode

vi.mock('../../format', () => ({ printResult: vi.fn() }))

import { ORCHESTRATION_HANDLERS } from '../orchestration'
import { printResult } from '../../format'
import { parseArgs } from '../../args'
import { ORCHESTRATION_COMMAND_SPECS } from '../../specs/orchestration'

const RECEIPT = {
  capability: 'orchestration.operator-recovery.v1',
  action: 'stop',
  runId: 'run_1',
  dispatchId: 'ctx_1',
  outcome: 'settled',
  worker: { state: 'stopped', processAction: 'closed_agent_terminal' },
  audit: {
    actionId: 'opact_1',
    actor: 'guardian',
    reason: 'controller gone at deadline',
    callerClass: 'undeclared',
    coordinatorAuthority: 'lost',
    mutationRequestId: null,
    recordedAt: '2026-01-01T00:00:00.000Z',
    completedAt: '2026-01-01T00:00:01.000Z'
  }
}

const operatorFlags = () =>
  new Map<string, string | boolean>([
    ['run', 'run_1'],
    ['dispatch', 'ctx_1'],
    ['actor', 'guardian'],
    ['reason', 'controller gone at deadline']
  ])

describe('orchestration operator recovery CLI', () => {
  beforeEach(() => {
    callMock.mockReset()
    vi.mocked(printResult).mockReset()
    process.exitCode = undefined
  })

  afterEach(() => {
    process.exitCode = originalExitCode
  })

  const invoke = (command: string, flags: Map<string, string | boolean>, json = true) => {
    const context = { flags, client: { call: callMock }, cwd: '/tmp', json }
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the handler reads only flags, client.call and json from this context.
    return ORCHESTRATION_HANDLERS[command](context as never)
  }

  it('sends the named Run, Dispatch and audit scope to operatorStop', async () => {
    callMock.mockResolvedValue({ result: RECEIPT })
    await invoke('orchestration operator-stop', operatorFlags())
    expect(callMock).toHaveBeenCalledWith('orchestration.operatorStop', {
      run: 'run_1',
      dispatch: 'ctx_1',
      operatorScope: { actor: 'guardian', reason: 'controller gone at deadline' }
    })
    expect(printResult).toHaveBeenCalled()
    expect(process.exitCode).toBeUndefined()
  })

  it('routes operator-release to its own method and exits 1 on an unknown outcome', async () => {
    callMock.mockResolvedValue({
      result: {
        ...RECEIPT,
        action: 'release',
        outcome: 'unknown',
        worker: { state: 'release_unknown' }
      }
    })
    await invoke('orchestration operator-release', operatorFlags())
    expect(callMock).toHaveBeenCalledWith(
      'orchestration.operatorRelease',
      expect.objectContaining({ run: 'run_1', dispatch: 'ctx_1' })
    )
    expect(process.exitCode).toBe(1)
  })

  it('keeps a retained release a success, because it names something left in place', async () => {
    callMock.mockResolvedValue({
      result: { ...RECEIPT, action: 'release', outcome: 'retained', worker: { state: 'retained' } }
    })
    await invoke('orchestration operator-release', operatorFlags())
    expect(process.exitCode).toBeUndefined()
  })

  it('rejects a missing actor before any RPC, so no unaudited request is sent', async () => {
    const flags = operatorFlags()
    flags.delete('actor')
    await expect(invoke('orchestration operator-stop', flags)).rejects.toThrow(/actor/)
    expect(callMock).not.toHaveBeenCalled()
  })

  it('declares the audit flags in the spec, so the CLI flag gate admits them', () => {
    const spec = ORCHESTRATION_COMMAND_SPECS.find(
      (candidate) => candidate.path.join(' ') === 'orchestration operator-stop'
    )
    expect(spec?.allowedFlags).toEqual(
      expect.arrayContaining(['run', 'dispatch', 'actor', 'reason', 'retry-request'])
    )
    expect(spec?.usage).toContain('--actor <name> --reason <text>')
    const parsed = parseArgs(
      [
        'orchestration',
        'operator-stop',
        ...'--run run_1 --dispatch ctx_1 --actor g --reason r'.split(' ')
      ],
      ORCHESTRATION_COMMAND_SPECS.map((spec) => spec.path),
      ORCHESTRATION_COMMAND_SPECS
    )
    expect(parsed.flags.get('actor')).toBe('g')
    expect(parsed.flags.get('reason')).toBe('r')
  })
})
