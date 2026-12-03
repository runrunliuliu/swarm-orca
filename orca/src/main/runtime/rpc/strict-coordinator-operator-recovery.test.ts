import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  COORD,
  OPERATOR,
  OTHER,
  WORKER,
  strictCoordinatorHarness
} from './strict-coordinator-test-fixture'
import { idOf, resultOf } from './orchestration-session-caller-test-fixture'
import type { RuntimeTerminalClose } from '../../../shared/runtime-terminal-contracts'
import {
  ORCHESTRATION_OPERATOR_RECOVERY_RUNTIME_CAPABILITY,
  RUNTIME_CAPABILITIES
} from '../../../shared/protocol-version'
import { ALL_RPC_METHODS } from './methods'

const SCOPE = {
  actor: 'deadline-guardian',
  reason: 'controller process gone at the trial deadline'
}

const refused = (code: string) => ({ ok: false, error: { code } })

const STOPPED_TERMINAL: RuntimeTerminalClose = {
  handle: WORKER,
  tabId: 'tab',
  ptyKilled: true
}

const UNPROVEN_TERMINAL: RuntimeTerminalClose = {
  handle: WORKER,
  tabId: 'tab',
  ptyKilled: false,
  ptyStopVerdict: 'unverifiable',
  ptyStopReason: 'the provider does not answer'
}

type OperatorRecoveryView = {
  outcome: string
  worker: { state: string; processAction?: string; lastError?: string | null }
  mutation?: { replayed: boolean }
}

function recoveryOf(response: unknown): OperatorRecoveryView {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the handler returns this receipt; each test still asserts the fields it reads with toMatchObject.
  return resultOf(response) as unknown as OperatorRecoveryView
}

/**
 * Deterministic half of issue #148: the audited operator stop/release path, its refusals, and the
 * rule that it may not settle what the owner could not prove. The native integration half lives in
 * `strict-run-operator-recovery.integration.test.ts`.
 */
describe('strict Run operator stop/release', () => {
  let h: ReturnType<typeof strictCoordinatorHarness>

  beforeEach(() => {
    h = strictCoordinatorHarness()
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: inspection reads only liveness off this summary, which the assertion supplies.
    vi.spyOn(h.runtime, 'showTerminal').mockResolvedValue({
      handle: WORKER,
      worktreeId: 'folder',
      connected: true,
      status: 'live'
    } as never)
    vi.spyOn(h.runtime, 'closeTerminal').mockResolvedValue(STOPPED_TERMINAL)
  })

  afterEach(() => h.close())

  /** A strict Run with one owned worker terminal, and, by default, a dead pinned Coordinator. */
  async function strictRunWithWorker(
    options: { coordinatorAlive?: boolean } = {}
  ): Promise<{ run: string; dispatch: string; task: string }> {
    const run = await h.create()
    const task = idOf(
      resultOf(
        await h.call(
          'orchestration.taskCreate',
          { run, callerTerminalHandle: COORD, spec: 'stop me' },
          COORD
        )
      ).task
    )
    const authority = h.authorities.get(WORKER)!
    const started = h.db.createStartingWorkerDispatch({
      creator: { kind: 'system' },
      maxDepth: Number.MAX_SAFE_INTEGER,
      taskId: task,
      startOptions: {},
      runtimeEpoch: h.runtime.getRuntimeId()
    })
    h.db.prepareStartingWorkerAuthority({
      dispatchId: started.dispatch.id,
      handle: WORKER,
      paneKey: authority.paneKey!,
      processIncarnation: authority.processIncarnation!,
      worktreeId: authority.worktreeId,
      setupState: 'not_applicable',
      effects: [{ kind: 'terminal', action: 'created', id: WORKER }],
      terminalOwnership: 'created'
    })
    h.db.markWorkerDispatchReady(started.dispatch.id)
    if (options.coordinatorAlive !== true) {
      // The controller process died: its live authority no longer resolves in this runtime.
      h.authorities.delete(COORD)
    }
    return { run, dispatch: started.dispatch.id, task }
  }

  function operatorParams(run: string, dispatch: string, overrides: Record<string, unknown> = {}) {
    return { run, dispatch, operatorScope: SCOPE, ...overrides }
  }

  it('is advertised on the one registry and capability list both transports serve', () => {
    expect(RUNTIME_CAPABILITIES).toContain(ORCHESTRATION_OPERATOR_RECOVERY_RUNTIME_CAPABILITY)
    const names = ALL_RPC_METHODS.map((method) => method.name)
    expect(names).toContain('orchestration.operatorStop')
    expect(names).toContain('orchestration.operatorRelease')
  })

  it('stops and releases one Dispatch without the pinned Coordinator proof, and records why', async () => {
    const { run, dispatch } = await strictRunWithWorker()

    const stopped = resultOf(
      await h.call('orchestration.operatorStop', operatorParams(run, dispatch))
    )
    expect(stopped).toMatchObject({
      capability: 'orchestration.operator-recovery.v1',
      action: 'stop',
      runId: run,
      dispatchId: dispatch,
      outcome: 'settled',
      worker: { state: 'stopped', processAction: 'closed_agent_terminal' },
      audit: {
        actor: SCOPE.actor,
        reason: SCOPE.reason,
        callerClass: 'undeclared',
        coordinatorAuthority: 'lost'
      }
    })
    expect(h.db.getWorkerDispatch(dispatch)?.state).toBe('stopped')

    const released = recoveryOf(
      await h.call('orchestration.operatorRelease', operatorParams(run, dispatch))
    )
    expect(released).toMatchObject({
      action: 'release',
      runId: run,
      dispatchId: dispatch,
      audit: { actor: SCOPE.actor, reason: SCOPE.reason, coordinatorAuthority: 'lost' }
    })
    // A retained release is a decision the owner path also reports, never a fake `released`;
    // the native integration test below covers the settled release.
    expect(['settled', 'retained']).toContain(released.outcome)

    const audit = h.db.listStrictOperatorActions(run)
    expect(audit.map((row) => [row.phase, row.action, row.dispatchId])).toEqual([
      ['intent', 'stop', dispatch],
      ['outcome', 'stop', dispatch],
      ['intent', 'release', dispatch],
      ['outcome', 'release', dispatch]
    ])
    expect(audit[0]).toMatchObject({
      actor: SCOPE.actor,
      reason: SCOPE.reason,
      coordinatorAuthority: 'lost'
    })
  })

  it('requires the audit actor and reason before any effect', async () => {
    const { run, dispatch } = await strictRunWithWorker()
    const close = vi.spyOn(h.runtime, 'closeTerminal')
    close.mockClear()

    for (const scope of [
      { actor: '  ', reason: 'deadline' },
      { actor: 'guardian', reason: ' ' }
    ]) {
      expect(
        await h.call('orchestration.operatorStop', { run, dispatch, operatorScope: scope })
      ).toMatchObject(refused('operator_audit_required'))
    }
    // A missing field never reaches the authority: the params schema refuses it first.
    for (const params of [
      { run, dispatch, operatorScope: { reason: 'deadline' } },
      { run, dispatch }
    ]) {
      expect(await h.call('orchestration.operatorStop', params)).toMatchObject(
        refused('invalid_argument')
      )
    }
    expect(close).not.toHaveBeenCalled()
    expect(h.db.listStrictOperatorActions(run)).toHaveLength(0)
  })

  it('refuses a Dispatch of another Run, an unknown Dispatch, and a non-strict Run', async () => {
    const { run, dispatch } = await strictRunWithWorker()
    const ordinaryRun = idOf(
      resultOf(
        await h.call('orchestration.runCreate', { from: OPERATOR, objective: 'ordinary' }, OPERATOR)
      ).run
    )
    const ordinaryTask = idOf(
      resultOf(
        await h.call(
          'orchestration.taskCreate',
          { run: ordinaryRun, callerTerminalHandle: OPERATOR, spec: 'plain' },
          OPERATOR
        )
      ).task
    )
    const manualId = idOf(
      resultOf(
        await h.call(
          'orchestration.dispatch',
          { run: ordinaryRun, from: OPERATOR, task: ordinaryTask, to: OTHER },
          OPERATOR
        )
      ).dispatch
    )

    expect(await h.call('orchestration.operatorStop', operatorParams(run, manualId))).toMatchObject(
      refused('operator_run_mismatch')
    )
    expect(
      await h.call('orchestration.operatorStop', operatorParams(run, 'dispatch_unknown'))
    ).toMatchObject(refused('operator_dispatch_not_found'))
    expect(
      await h.call('orchestration.operatorStop', operatorParams(ordinaryRun, manualId))
    ).toMatchObject(refused('operator_not_applicable'))
    // Nothing was stopped or released on either Run.
    expect(h.db.getDispatchContextById(manualId)?.status).toBe('dispatched')
    expect(h.db.getWorkerDispatch(dispatch)?.state).not.toBe('stopped')
    expect(h.db.listStrictOperatorActions(run)).toHaveLength(0)
  })

  it('leaves a live pinned Coordinator in charge of its own Run', async () => {
    const { run, dispatch } = await strictRunWithWorker({ coordinatorAlive: true })
    // The operator needs no proof; the refusal comes from the owner still being the owner.
    expect(await h.call('orchestration.operatorStop', operatorParams(run, dispatch))).toMatchObject(
      refused('operator_owner_live')
    )
    expect(h.db.getWorkerDispatch(dispatch)?.state).not.toBe('stopped')
    expect(h.db.listStrictOperatorActions(run)).toHaveLength(0)
  })

  it('refuses a Run member and a claiming Coordinator, because both have their own path', async () => {
    const { run, dispatch } = await strictRunWithWorker()
    for (const caller of [WORKER, COORD]) {
      expect(
        await h.call('orchestration.operatorStop', operatorParams(run, dispatch), caller)
      ).toMatchObject(refused('operator_scope_violation'))
    }
    expect(h.db.listStrictOperatorActions(run)).toHaveLength(0)
  })

  it('spends the operator scope on stop/release only', async () => {
    const { run, dispatch, task } = await strictRunWithWorker()
    const attempts: [string, Record<string, unknown>][] = [
      ['orchestration.runRetireStrict', { run, generation: 1, decision: 'close' }],
      ['orchestration.workerStop', { dispatch }],
      ['orchestration.workerRelease', { dispatch }],
      ['orchestration.taskCreate', { run, callerTerminalHandle: COORD, spec: 'new work' }],
      ['orchestration.dispatch', { run, from: COORD, task, to: WORKER }],
      ['orchestration.workerStart', { run, from: COORD, spec: 'new work' }],
      ['orchestration.boardClose', { run }],
      ['orchestration.boardRevokeMember', { run, dispatch }]
    ]
    for (const [method, params] of attempts) {
      const response = await h.call(method, { ...params, operatorScope: SCOPE })
      if (method.startsWith('orchestration.board')) {
        // Board owner actions have no method in this build; when D3 adds them the scope guard is
        // what refuses the operator scope, so an unknown method is the honest current answer.
        expect(response).toMatchObject(refused('method_not_found'))
        continue
      }
      expect(response).toMatchObject(refused('operator_scope_violation'))
    }
    expect(h.db.getWorkerDispatch(dispatch)?.state).not.toBe('stopped')
    expect(h.db.listTasks({ runId: run })).toHaveLength(1)
    expect(h.db.listStrictOperatorActions(run)).toHaveLength(0)
  })

  it('reports unknown and leaves the Dispatch unsettled when exit is not proven', async () => {
    const { run, dispatch } = await strictRunWithWorker()
    vi.spyOn(h.runtime, 'closeTerminal').mockResolvedValue(UNPROVEN_TERMINAL)

    const stopped = recoveryOf(
      await h.call('orchestration.operatorStop', operatorParams(run, dispatch))
    )
    expect(stopped).toMatchObject({
      outcome: 'unknown',
      worker: { state: 'stop_unknown', processAction: 'closed_agent_terminal' }
    })
    expect(stopped.worker.lastError ?? '').not.toContain('exited')
    expect(h.db.getWorkerDispatch(dispatch)?.state).not.toBe('stopped')
    const audit = h.db.listStrictOperatorActions(run)
    expect(audit.at(-1)).toMatchObject({ phase: 'outcome', action: 'stop' })
    expect(audit.at(-1)?.receipt).toMatchObject({
      outcome: { state: 'stop_unknown' }
    })
  })

  it('refuses a retired Run, whose Dispatches retirement already settled', async () => {
    const { run, dispatch } = await strictRunWithWorker()
    h.db.db
      .prepare('INSERT INTO strict_run_retirements (run_id, generation, receipt) VALUES (?, ?, ?)')
      .run(run, 1, JSON.stringify({ runId: run, decision: 'test' }))
    expect(await h.call('orchestration.operatorStop', operatorParams(run, dispatch))).toMatchObject(
      refused('operator_run_retired')
    )
    expect(h.db.listStrictOperatorActions(run)).toHaveLength(0)
  })

  it('keeps the audit rows append-only', async () => {
    const { run, dispatch } = await strictRunWithWorker()
    await h.call('orchestration.operatorStop', operatorParams(run, dispatch))
    expect(h.db.listStrictOperatorActions(run)).toHaveLength(2)
    expect(() =>
      h.db.db.prepare("UPDATE strict_run_operator_actions SET actor = 'someone'").run()
    ).toThrow(/operator audit is immutable/)
    expect(() => h.db.db.prepare('DELETE FROM strict_run_operator_actions').run()).toThrow(
      /operator audit is immutable/
    )
  })

  it('replays one request id as the stored receipt instead of acting twice', async () => {
    const { run, dispatch } = await strictRunWithWorker()
    const close = vi.spyOn(h.runtime, 'closeTerminal')
    const requestId = 'req-operator-replay'
    const first = recoveryOf(
      await h.call(
        'orchestration.operatorStop',
        operatorParams(run, dispatch),
        undefined,
        requestId
      )
    )
    const closes = close.mock.calls.length
    const second = recoveryOf(
      await h.call(
        'orchestration.operatorStop',
        operatorParams(run, dispatch),
        undefined,
        requestId
      )
    )
    const strip = (receipt: OperatorRecoveryView) => {
      const { mutation: _mutation, ...rest } = receipt
      return rest
    }
    expect(strip(second)).toEqual(strip(first))
    expect(second.mutation?.replayed).toBe(true)
    expect(close.mock.calls.length).toBe(closes)
    expect(h.db.listStrictOperatorActions(run)).toHaveLength(2)
  })
})
