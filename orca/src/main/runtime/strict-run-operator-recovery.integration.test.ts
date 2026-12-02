/**
 * Native integration half of issue #148: a real runtime, a real orchestration database and the real
 * RPC dispatcher, with only the host process layer stubbed. It stops and releases one Dispatch of a
 * strict Run whose pinned Coordinator process died, keeps the audit trail, and proves that a second
 * Run with a live owner is untouched.
 *
 * Deterministic (D) coverage of the refusals lives in `rpc/strict-coordinator-operator-recovery.test.ts`.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { OrcaRuntimeService } from './orca-runtime'
import { OrchestrationDb } from './orchestration/db'
import { RpcDispatcher } from './rpc/dispatcher'
import { ORCHESTRATION_METHODS } from './rpc/methods/orchestration'
import {
  orchestrationRequest,
  idOf,
  resultOf
} from './rpc/orchestration-session-caller-test-fixture'
import type { OrchestrationCompatibilityEvidence } from '../../shared/orchestration-compatibility-evidence'
import { store, TEST_WORKTREE_ID, TEST_WORKTREE_PATH } from './orca-runtime-test-fixtures.spec'

const WORKTREE_ID = TEST_WORKTREE_ID
const WORKTREE_SELECTOR = `path:${TEST_WORKTREE_PATH}`

type Harness = {
  runtime: OrcaRuntimeService
  db: OrchestrationDb
  dispatcher: RpcDispatcher
  createTerminal: (label: string) => Promise<{
    handle: string
    ptyId: string
    paneKey: string
    evidence: OrchestrationCompatibilityEvidence
  }>
  call: (method: string, params: Record<string, unknown>, caller?: string) => Promise<unknown>
  directory: string
}

const cleanups: (() => void)[] = []

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup()
  }
})

async function createHarness(): Promise<Harness> {
  const directory = mkdtempSync(join(tmpdir(), 'orca-operator-recovery-'))
  const db = new OrchestrationDb(join(directory, 'orchestration.db'))
  const runtime = new OrcaRuntimeService(store)
  runtime.setOrchestrationDb(db)
  // The fixture store has no selector index, so name this one workspace directly.
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the spy replaces one protected resolver; the assertion names only it and nothing else is read through it.
  const hostInternals = runtime as unknown as {
    resolveTerminalWorkspaceLaunchScope: (selector: string) => Promise<unknown>
  }
  vi.spyOn(hostInternals, 'resolveTerminalWorkspaceLaunchScope').mockResolvedValue({
    id: WORKTREE_ID,
    path: TEST_WORKTREE_PATH,
    connectionId: null,
    repo: null,
    folderWorkspace: null
  })
  const spawned: { ptyId: string; env: Record<string, string> }[] = []
  const spawn = vi.fn().mockImplementation(async (options: { env?: Record<string, string> }) => {
    const ptyId = `pty-operator-${spawned.length + 1}`
    spawned.push({ ptyId, env: options.env ?? {} })
    return { id: ptyId, incarnationId: `inc-${spawned.length}` }
  })
  const ptyController = {
    spawn,
    write: () => true,
    kill: () => true,
    getForegroundProcess: async () => null
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the stub controller implements exactly the members this test drives; no other PTY method is reached.
  runtime.setPtyController(ptyController as never)
  runtime.attachWindow(1)
  runtime.syncWindowGraph(1, { tabs: [], leaves: [] })
  cleanups.push(() => {
    db.close()
    rmSync(directory, { recursive: true, force: true })
  })

  const dispatcher = new RpcDispatcher({ runtime, methods: ORCHESTRATION_METHODS })
  const evidenceByHandle = new Map<string, OrchestrationCompatibilityEvidence>()

  async function createTerminal(label: string) {
    const spawnedBefore = spawned.length
    const terminal = await runtime.createTerminal(WORKTREE_SELECTOR, {
      command: label,
      launchConfig: { agentCommand: label, agentArgs: '', agentEnv: {} }
    })
    const spawnRecord = spawned[spawnedBefore]!
    const paneKey = spawnRecord.env.ORCA_PANE_KEY
    const launchToken = spawnRecord.env.ORCA_AGENT_LAUNCH_TOKEN
    if (!paneKey || !launchToken) {
      throw new Error('a launchConfig terminal must be stamped with a pane key and launch token')
    }
    const evidence: OrchestrationCompatibilityEvidence = {
      terminalHandle: terminal.handle,
      paneKey,
      launchToken
    }
    evidenceByHandle.set(terminal.handle, evidence)
    return { handle: terminal.handle, ptyId: spawnRecord.ptyId, paneKey, evidence }
  }

  async function call(method: string, params: Record<string, unknown>, caller?: string) {
    return dispatcher.dispatch(
      orchestrationRequest(method, params, {
        evidence: caller ? evidenceByHandle.get(caller) : undefined
      })
    )
  }

  return { runtime, db, dispatcher, createTerminal, call, directory }
}

describe('native operator stop/release after the strict controller died', () => {
  it('stops and releases one Run Dispatch, records the audit, and leaves another Run alone', async () => {
    const h = await createHarness()

    // Run A: the Run under the deadline fallback. Its Coordinator dies below.
    const coordinatorA = await h.createTerminal('peer-controller-a')
    const runA = idOf(
      resultOf(
        await h.call(
          'orchestration.runCreateStrict',
          { from: coordinatorA.handle, objective: 'deadline fallback' },
          coordinatorA.handle
        )
      ).run
    )
    const workerA = await h.createTerminal('peer-worker-a')
    const dispatchA = pidDispatch(h, runA, workerA, 'deadline work')
    const workerAFinished = await h.createTerminal('peer-worker-a2')

    // Run B: an independent strict Run whose owner stays alive.
    const coordinatorB = await h.createTerminal('peer-controller-b')
    const runB = idOf(
      resultOf(
        await h.call(
          'orchestration.runCreateStrict',
          { from: coordinatorB.handle, objective: 'stays unaffected' },
          coordinatorB.handle
        )
      ).run
    )
    const workerB = await h.createTerminal('peer-worker-b')
    const dispatchB = pidDispatch(h, runB, workerB, 'other work')

    const staleCaller = h.runtime.verifyOrchestrationCompatibilityCaller(coordinatorA.evidence, {
      currentRuntimeLaunchSufficient: true
    })
    expect(staleCaller).not.toBeNull()

    // The controller process dies: no live PTY carries its pinned incarnation any more.
    h.runtime.onPtyExit(coordinatorA.ptyId, 1)
    expect(
      h.runtime.verifyOrchestrationCompatibilityCaller(coordinatorA.evidence, {
        currentRuntimeLaunchSufficient: true
      })
    ).toBeNull()
    expect(
      await h.call('orchestration.taskCreate', {
        run: runA,
        callerTerminalHandle: coordinatorA.handle,
        spec: 'no more owner work'
      })
    ).toMatchObject({ ok: false, error: { code: 'strict_coordinator_required' } })

    const scope = { actor: 'trial-guardian', reason: 'controller exited at the deadline' }
    const stopped = resultOf(
      await h.call('orchestration.operatorStop', {
        run: runA,
        dispatch: dispatchA,
        operatorScope: scope
      })
    )
    expect(stopped).toMatchObject({
      action: 'stop',
      outcome: 'settled',
      worker: { state: 'stopped', processAction: 'closed_agent_terminal' },
      audit: { actor: scope.actor, reason: scope.reason, coordinatorAuthority: 'lost' }
    })
    expect(h.db.getWorkerDispatch(dispatchA)?.state).toBe('stopped')

    // A stopped Dispatch is not post-completion cleanup: release reports the same `retained`
    // decision the owner path reports, and never a fake `released`.
    const retained = resultOf(
      await h.call('orchestration.operatorRelease', {
        run: runA,
        dispatch: dispatchA,
        operatorScope: scope
      })
    )
    expect(retained).toMatchObject({
      action: 'release',
      outcome: 'retained',
      worker: { state: 'retained', reason: 'worker_state_unproven' }
    })

    // A Dispatch that finished before the controller died is the release case: the fallback
    // completes it, so the deadline does not strand a terminal nobody can release.
    const dispatchFinished = pidDispatch(h, runA, workerAFinished, 'finished work')
    h.db.settleWorkerReport({
      taskId: h.db.getDispatchContextById(dispatchFinished)!.task_id,
      dispatchId: dispatchFinished,
      outcome: 'succeeded',
      result: 'done'
    })
    const released = resultOf(
      await h.call('orchestration.operatorRelease', {
        run: runA,
        dispatch: dispatchFinished,
        operatorScope: scope
      })
    )
    expect(released).toMatchObject({ action: 'release', outcome: 'settled' })
    expect(h.db.getWorkerTerminalResourceByOwner(dispatchFinished)?.release_state).toBe('released')

    // The audit is durable and append-only, with the effect's evidence inside the outcome row.
    const audit = h.db.listStrictOperatorActions(runA)
    expect(audit.map((row) => [row.phase, row.action, row.dispatchId])).toEqual([
      ['intent', 'stop', dispatchA],
      ['outcome', 'stop', dispatchA],
      ['intent', 'release', dispatchA],
      ['outcome', 'release', dispatchA],
      ['intent', 'release', dispatchFinished],
      ['outcome', 'release', dispatchFinished]
    ])
    expect(audit[1]?.receipt).toMatchObject({ outcome: { state: 'stopped' } })
    expect(audit.every((row) => row.actor === scope.actor && row.reason === scope.reason)).toBe(
      true
    )

    // Run B: its live owner blocks the fallback, and nothing of Run A touched it.
    expect(
      await h.call('orchestration.operatorStop', {
        run: runB,
        dispatch: dispatchB,
        operatorScope: scope
      })
    ).toMatchObject({ ok: false, error: { code: 'operator_owner_live' } })
    expect(h.db.getWorkerDispatch(dispatchB)?.state).not.toBe('stopped')
    expect(h.db.listStrictOperatorActions(runB)).toHaveLength(0)
    expect(h.db.getWorkerTerminalResourceByOwner(dispatchB)?.ownership_state).toBe('owned')
  })
})

/** A ready Dispatch whose owned terminal is the one this runtime really created. */
function pidDispatch(
  h: Harness,
  run: string,
  terminal: { handle: string; paneKey: string },
  spec: string
): string {
  const task = h.db.createTask({ spec, runId: run })
  const started = h.db.createStartingWorkerDispatch({
    creator: { kind: 'system' },
    maxDepth: Number.MAX_SAFE_INTEGER,
    taskId: task.id,
    startOptions: {},
    runtimeEpoch: h.runtime.getRuntimeId()
  })
  const processIncarnation = h.runtime.getTerminalProcessIncarnation(terminal.handle)
  if (!processIncarnation) {
    throw new Error('the created terminal has no process incarnation')
  }
  h.db.prepareStartingWorkerAuthority({
    dispatchId: started.dispatch.id,
    handle: terminal.handle,
    paneKey: terminal.paneKey,
    processIncarnation,
    worktreeId: WORKTREE_ID,
    // Release re-proves the recorded process on its own host scope; without one every release
    // would answer `identity_unproven`, which is a fixture gap and not a property of the path.
    hostScope: JSON.stringify({ kind: 'local', hostId: 'local' }),
    setupState: 'not_applicable',
    effects: [{ kind: 'terminal', action: 'created', id: terminal.handle }],
    terminalOwnership: 'created'
  })
  h.db.markWorkerDispatchReady(started.dispatch.id)
  return started.dispatch.id
}
