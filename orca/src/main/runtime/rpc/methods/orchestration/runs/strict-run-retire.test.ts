import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import {
  COORD,
  OTHER,
  WORKER,
  strictCoordinatorHarness
} from '../../../strict-coordinator-test-fixture'
import { resultOf } from '../../../orchestration-session-caller-test-fixture'
import { retiredResidualOwnerAction } from './strict-run-retire'
import { isOrchestrationMutation } from '../../../../../../shared/orchestration-rpc-contract'

// Why a schema rather than a hand-written type plus `as unknown as`: the retirement receipt is built
// inline by the handler and is not exported, so a re-declared test type can drift from it silently.
// Parsing the response checks the fields these cases read, and the inferred type is the one they use.
const retirementReceiptSchema = z.object({
  runId: z.string(),
  coordinatorState: z.string(),
  generation: z.number(),
  exitedProcesses: z.array(z.unknown()),
  processLiveness: z.array(z.object({ dispatchId: z.string(), verdict: z.string() })),
  unidentifiedProcesses: z.object({
    dispatchIds: z.array(z.string()),
    resourceIds: z.array(z.string())
  }),
  // Loose entries: a residual carries provenance and commands the handler may extend, and the cases
  // assert on those with `toMatchObject`. Only the two fields they read are pinned here.
  residualTerminals: z.array(
    z.looseObject({
      dispatchId: z.string(),
      nextSteps: z.array(z.string()),
      ownerAction: z.string(),
      releaseRefusedAfterRetirement: z.looseObject({
        method: z.string(),
        command: z.string(),
        code: z.string(),
        reason: z.string(),
        source: z.string()
      })
    })
  ),
  residualTerminalsSummary: z.object({
    total: z.number(),
    retained: z.number(),
    neverReleased: z.number()
  }),
  residualAcceptance: z
    .object({ reason: z.string(), acceptedResidualTerminals: z.number() })
    .nullable(),
  nextSteps: z.array(z.string())
})

type RetirementReceipt = z.infer<typeof retirementReceiptSchema>

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

const receiptOf = (response: unknown): RetirementReceipt =>
  retirementReceiptSchema.parse(resultOf(response))

type RefusalData = {
  runId?: string
  blockers?: unknown[]
  nextSteps?: string[]
}

function refusalData(value: unknown): RefusalData {
  if (value === undefined) {
    return {}
  }
  if (!isRecord(value)) {
    throw new Error(`expected refusal data to be an object, got ${JSON.stringify(value)}`)
  }
  const { runId, blockers, nextSteps } = value
  if (runId !== undefined && typeof runId !== 'string') {
    throw new Error(`expected a Run id, got ${JSON.stringify(runId)}`)
  }
  if (blockers !== undefined && !Array.isArray(blockers)) {
    throw new Error(`expected a blocker list, got ${JSON.stringify(blockers)}`)
  }
  if (
    nextSteps !== undefined &&
    !(Array.isArray(nextSteps) && nextSteps.every((step) => typeof step === 'string'))
  ) {
    throw new Error(`expected next steps to be strings, got ${JSON.stringify(nextSteps)}`)
  }
  return { runId, blockers, nextSteps }
}

function errorOf(response: unknown): {
  code: string
  message: string
  data: RefusalData
} {
  // Why not a cast: a refusal is the association's whole output here, and a renamed `error` field
  // silently turned every one of these cases into "undefined is not a function" before.
  if (!isRecord(response) || !isRecord(response.error)) {
    throw new Error(`expected a refusal, got ${JSON.stringify(response)}`)
  }
  expect(response.ok).toBe(false)
  const { code, message, data } = response.error
  if (typeof code !== 'string' || typeof message !== 'string') {
    throw new Error(`expected a coded refusal, got ${JSON.stringify(response.error)}`)
  }
  return { code, message, data: refusalData(data) }
}

/** CLI verb → RPC method, for the only verbs a retirement receipt may legitimately name. */
const CLI_METHODS: Record<string, string> = {
  'worker-show': 'orchestration.workerShow',
  'worker-list': 'orchestration.workerList',
  'worker-read': 'orchestration.workerRead',
  'worker-release': 'orchestration.workerRelease',
  'worker-stop': 'orchestration.workerStop',
  'worker-abandon': 'orchestration.workerAbandon',
  'worker-retain': 'orchestration.workerRetain',
  'task-update': 'orchestration.taskUpdate',
  'gate-resolve': 'orchestration.gateResolve',
  'run-show': 'orchestration.runShow'
}

/** The RPC method each `orca orchestration …` step would call, so a test can ask the fence. */
function methodsOf(steps: readonly string[]): string[] {
  return steps.map((step) => {
    const verb = /^orca orchestration ([a-z-]+)/.exec(step)?.[1]
    expect(verb, step).toBeDefined()
    const method = CLI_METHODS[verb!]
    expect(method, `unmapped step: ${step}`).toBeDefined()
    return method!
  })
}

/** Only calls a retired Run still answers: reads are not orchestration mutations. */
function fencedSteps(steps: readonly string[]): string[] {
  return methodsOf(steps).filter((method) => isOrchestrationMutation(method, {}))
}

// Why this file: retirement used to refuse whenever any recorded Worker process was still alive,
// and treated an unanswerable host as live. A settled background surface outlives its Dispatch and
// has no release path, so that rule deadlocked a Run while `worker-list --terminal-state
// reclaimable` reported nothing to reclaim. Settlement and resource-release state are the decision;
// liveness is recorded in the receipt for follow-up.
describe('strict Run retirement follows settlement, not process liveness', () => {
  let h: ReturnType<typeof strictCoordinatorHarness>
  beforeEach(() => {
    h = strictCoordinatorHarness(false)
  })
  afterEach(() => {
    h.close()
    vi.restoreAllMocks()
  })

  const retire = (run: string, caller = COORD, generation = 1, acceptResiduals?: string) =>
    h.call(
      'orchestration.runRetireStrict',
      {
        run,
        from: caller,
        generation,
        decision: 'archive/reconciled.json',
        ...(acceptResiduals === undefined ? {} : { acceptResiduals })
      },
      caller
    )

  async function settleDispatch(dispatch: string, from = WORKER) {
    const task = h.db.getDispatchContextById(dispatch)!.task_id
    resultOf(
      await h.call(
        'orchestration.send',
        {
          from,
          type: 'worker_done',
          payload: JSON.stringify({ taskId: task, dispatchId: dispatch, outcome: 'succeeded' })
        },
        from
      )
    )
  }

  async function settled() {
    const run = await h.create()
    const dispatch = await h.dispatch(run)
    await settleDispatch(dispatch)
    return { run, dispatch, task: h.db.getDispatchContextById(dispatch)!.task_id }
  }

  /** The pane key `dispatch` was launched on, so a resource row can prove its own identity. */
  function paneKeyOf(dispatchId: string): string {
    const handle = h.db.getDispatchContextById(dispatchId)!.assignee_handle!
    return h.authorities.get(handle)!.paneKey!
  }

  function insertResource(
    dispatchId: string,
    fields: { release_state: string; ownership_state: string; retained_reason?: string }
  ) {
    h.db.db
      .prepare(
        `INSERT INTO worker_terminal_resources
          (id, origin_dispatch_id, owner_dispatch_id, terminal_handle, pane_key,
           process_incarnation, host_scope, ownership_state, release_state, retained_reason)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        `res_${dispatchId}`,
        dispatchId,
        dispatchId,
        WORKER,
        paneKeyOf(dispatchId),
        h.authorities.get(WORKER)!.processIncarnation,
        JSON.stringify({ kind: 'local', hostId: 'local' }),
        fields.ownership_state,
        fields.release_state,
        fields.retained_reason ?? null
      )
  }

  function insertWorker(dispatchId: string, state: string) {
    h.db.db
      .prepare('INSERT INTO worker_dispatches (dispatch_id, state, stage) VALUES (?, ?, ?)')
      .run(dispatchId, state, 'accepted')
  }

  /** What a started local Worker leaves behind — and keeps after its own release. */
  function insertStartedWorker(dispatchId: string, handle = WORKER) {
    insertWorker(dispatchId, 'succeeded')
    h.db.db
      .prepare('UPDATE worker_dispatches SET agent_terminal_handle = ? WHERE dispatch_id = ?')
      .run(handle, dispatchId)
    if (handle === WORKER) {
      insertResource(dispatchId, { release_state: 'not_requested', ownership_state: 'owned' })
    }
  }

  /** The host calls `worker-release` makes, stubbed: the close path runs, no pane is closed. */
  function stubReleaseHost() {
    vi.spyOn(h.runtime, 'showTerminal').mockResolvedValue({
      handle: WORKER,
      ptyId: 'pty_worker',
      worktreeId: 'folder',
      worktreePath: '/work/folder',
      branch: 'main',
      tabId: 'tab',
      leafId: 'leaf',
      title: null,
      connected: true,
      writable: true,
      lastOutputAt: null,
      preview: '',
      paneRuntimeId: 1,
      rendererGraphEpoch: 0
    })
    vi.spyOn(h.runtime, 'closeTerminal').mockResolvedValue({
      handle: WORKER,
      tabId: 'tab',
      ptyKilled: true
    })
    vi.spyOn(h.runtime, 'readTerminal').mockResolvedValue({
      handle: WORKER,
      status: 'running',
      tail: ['worker output'],
      truncated: false,
      nextCursor: '1'
    })
  }

  /** What the execution host answers about the recorded process, which retirement only records. */
  function processLiveness(verdict: 'live' | 'exited') {
    return vi
      .spyOn(h.runtime, 'inspectTerminalProcessIncarnationLiveness')
      .mockResolvedValue(verdict)
  }

  it('retires a settled Run whose background surface is still live, and offers only steps the retired Run still accepts', async () => {
    const { run, dispatch } = await settled()
    insertResource(dispatch, {
      release_state: 'retained',
      ownership_state: 'user_owned',
      retained_reason: 'user_takeover'
    })
    // A settled Worker row is what `worker-release` needs to reach the ownership decision at all;
    // without it the release answers `no_owned_resource` and proves nothing about the fence.
    insertWorker(dispatch, 'succeeded')
    processLiveness('live')

    // Positive control for "the advice must be executable where it is given": this is the same
    // surface and the same command, and before retirement the pinned Coordinator can run it — the
    // fence accepts it and answers a release receipt (`retained`, because the row is user-owned).
    expect(
      resultOf(await h.call('orchestration.workerRelease', { dispatch }, COORD))
    ).toMatchObject({ dispatchId: dispatch, state: 'retained', reason: 'user_takeover' })

    const receipt = receiptOf(
      await retire(run, COORD, 1, 'user-owned pane is the human owner’s to close')
    )

    expect(receipt).toMatchObject({
      runId: run,
      coordinatorState: 'retired',
      generation: 2,
      exitedProcesses: []
    })
    // Liveness is recorded, never the decision — the deadlock this file exists for.
    expect(receipt.processLiveness).toEqual([
      expect.objectContaining({ dispatchId: dispatch, verdict: 'live' })
    ])
    // The deadlock's other half: the surface is named — as a record of what retirement leaves
    // behind, with the fence that now rejects its reclaim command, and with the reads that still run.
    const [residual] = receipt.residualTerminals
    expect(residual).toMatchObject({
      dispatchId: dispatch,
      terminalHandle: WORKER,
      releaseState: 'retained',
      retainedReason: 'user_takeover',
      settlement: 'retained',
      releaseRefusedAfterRetirement: {
        method: 'orchestration.workerRelease',
        command: `orca orchestration worker-release --dispatch ${dispatch} --json`,
        code: 'strict_coordinator_required',
        source: expect.stringContaining('assertStrictCoordinator')
      }
    })
    expect(residual!.releaseRefusedAfterRetirement.reason).toContain(run)
    expect(residual!.releaseRefusedAfterRetirement.source).toContain(
      'ORCHESTRATION_MUTATION_METHODS'
    )
    expect(residual!.nextSteps).toEqual([
      `orca orchestration worker-show --dispatch ${dispatch} --json`,
      `orca orchestration worker-list --run ${run} --json`
    ])
    // Nothing the receipt offers is a mutation, so no caller can follow it into the fence...
    expect(fencedSteps(residual!.nextSteps)).toEqual([])
    // ...nothing it offers smuggles in the close that release forbids as a substitute...
    expect(residual!.nextSteps.some((step) => /terminal[ -]close/.test(step))).toBe(false)
    // ...and recommending `worker-release` here is the "gave a road that does not run" failure.
    expect(receipt.nextSteps.some((step) => step.includes('worker-release'))).toBe(false)
    expect(receipt.residualTerminalsSummary).toEqual({
      total: 1,
      retained: 1,
      neverReleased: 0
    })
    // Each step it does name is accepted on the retired Run, by the pinned Coordinator.
    expect(resultOf(await h.call('orchestration.workerShow', { dispatch }, COORD))).toMatchObject({
      dispatch: expect.objectContaining({ id: dispatch })
    })
    expect(resultOf(await h.call('orchestration.workerList', { run }, COORD))).toBeDefined()

    // The command the receipt used to recommend, run by the same pinned Coordinator on its own
    // (retired) Run: refused, with the code the receipt cites as its source of truth.
    const refusedAfterRetirement = errorOf(
      await h.call('orchestration.workerRelease', { dispatch }, COORD)
    )
    expect(refusedAfterRetirement.code).toBe('strict_coordinator_required')
    expect(refusedAfterRetirement.message).toContain(
      'only the pinned, current Coordinator may perform this operation'
    )
    expect(residual!.ownerAction).toContain('orchestration owner')
    expect(residual!.ownerAction).toContain('strict_coordinator_required')
    // The action, not just a decision: the literal argv a reader can run, plus why closing is not
    // the release this receipt refuses.
    expect(residual!.ownerAction).toContain(`orca terminal close --terminal ${WORKER}`)
    expect(residual!.ownerAction).toContain('never a release substitute')
    expect(residual!.ownerAction).toContain('settles nothing')

    expect(h.db.getRun(run)?.consumer_generation).toBe(2)
    // Retirement must not leave the Coordinator pinned: a fresh strict Run is possible right away.
    const nextRun = await h.create()
    await h.dispatch(nextRun)
    expect(nextRun).not.toBe(run)
  })

  it.each(['unverifiable', 'thrown'] as const)(
    'retires when the execution host cannot answer instead of reading absence as live (%s)',
    async (mode) => {
      const { run } = await settled()
      const probe = vi.spyOn(h.runtime, 'inspectTerminalProcessIncarnationLiveness')
      if (mode === 'unverifiable') {
        probe.mockResolvedValue('unverifiable')
      } else {
        probe.mockRejectedValue(new Error('host_unavailable'))
      }

      const receipt = receiptOf(await retire(run))

      expect(receipt).toMatchObject({ runId: run, coordinatorState: 'retired' })
      // Absence is not a refusal any more; asking the execution host is the receipt's next step.
      expect(receipt.nextSteps).toContain(
        `orca orchestration worker-list --run ${run} --include-remote --json`
      )
      // A thrown probe is the same absence of evidence as an `unverifiable` answer.
      expect(receipt.processLiveness).toEqual([
        expect.objectContaining({ verdict: 'unverifiable' })
      ])
    }
  )

  it('still blocks a Worker that has not settled, even with a proven-exited process', async () => {
    const run = await h.create()
    const dispatch = await h.dispatch(run)
    const probe = vi
      .spyOn(h.runtime, 'inspectTerminalProcessIncarnationLiveness')
      .mockResolvedValue('exited')

    const refusal = errorOf(await retire(run))

    expect(refusal.code).toBe('strict_coordinator_required')
    expect(refusal.data.blockers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'dispatch', id: dispatch }),
        expect.objectContaining({
          kind: 'task',
          id: h.db.getDispatchContextById(dispatch)!.task_id
        })
      ])
    )
    // Actionable, not just refused: the settle commands are the next step.
    expect(refusal.data.nextSteps).toEqual(
      expect.arrayContaining([
        `orca orchestration worker-stop --dispatch ${dispatch} --json`,
        `orca orchestration worker-abandon --dispatch ${dispatch} --json`
      ])
    )
    expect(refusal.message).toContain(`Run ${run}`)
    expect(h.db.getRun(run)?.consumer_generation).toBe(1)
    expect(probe).not.toHaveBeenCalled()
  })

  it.each(['start_unknown', 'stop_unknown', 'ready', 'stopping'])(
    'blocks an unresolved worker state (%s) with the commands that resolve it',
    async (state) => {
      const { run, dispatch } = await settled()
      insertWorker(dispatch, state)

      const refusal = errorOf(await retire(run))

      expect(refusal.data.blockers).toEqual([
        expect.objectContaining({ kind: 'worker', id: dispatch, state })
      ])
      expect(refusal.data.nextSteps).toContain(
        `orca orchestration worker-stop --dispatch ${dispatch} --json`
      )
      expect(h.db.getRun(run)?.consumer_generation).toBe(1)
    }
  )

  it('blocks an unfinished release, and asks a retained one to be accepted explicitly', async () => {
    const { run, dispatch } = await settled()
    insertResource(dispatch, { release_state: 'releasing', ownership_state: 'owned' })
    const refusal = errorOf(await retire(run))
    expect(refusal.data.blockers).toEqual([
      expect.objectContaining({
        kind: 'resource',
        id: dispatch,
        resourceId: `res_${dispatch}`,
        state: 'releasing'
      })
    ])
    // The blocker is reported on an unretired Run, so `worker-release` is the right advice there:
    // it is the same call the case above proves is accepted before retirement and refused after.
    const blockingRelease = refusal.data.nextSteps!.filter((step) =>
      step.includes('worker-release')
    )
    expect(blockingRelease).toEqual([
      `orca orchestration worker-release --dispatch ${dispatch} --json`
    ])
    expect(fencedSteps(blockingRelease)).toEqual(['orchestration.workerRelease'])
    const shown = resultOf(await h.call('orchestration.runShow', { id: run }))
    expect(shown.strictRetirement).toBeUndefined()

    // Retention is a decision, not an unfinished operation, so it is no longer an unfinished
    // release: the same Run retires on the same settlement once the leftover is acknowledged.
    h.db.db.prepare(`UPDATE worker_terminal_resources SET release_state = 'retained'`).run()
    processLiveness('live')
    const unacknowledged = errorOf(await retire(run))
    expect(unacknowledged.code).toBe('strict_coordinator_required')
    expect(unacknowledged.data.blockers).toEqual([
      expect.objectContaining({ kind: 'resource', id: dispatch, state: 'retained' })
    ])
    expect(unacknowledged.data.nextSteps).toContain(
      `orca orchestration worker-release --dispatch ${dispatch} --json`
    )
    expect(unacknowledged.data.nextSteps!.some((step) => step.includes('--accept-residuals'))).toBe(
      true
    )
    expect(h.db.getRun(run)?.consumer_generation).toBe(1)

    const receipt = receiptOf(await retire(run, COORD, 1, 'kept for post-mortem review'))
    expect(receipt).toMatchObject({
      coordinatorState: 'retired',
      residualAcceptance: { reason: 'kept for post-mortem review', acceptedResidualTerminals: 1 }
    })
  })

  it('blocks a pending decision gate and names gate-resolve', async () => {
    const { run, task } = await settled()
    h.db.db
      .prepare(
        `INSERT INTO decision_gates (id, run_id, task_id, question, status)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run('gate_1', run, task, 'ship it?', 'pending')

    const refusal = errorOf(await retire(run))

    expect(refusal.data.blockers).toEqual([
      expect.objectContaining({ kind: 'gate', id: 'gate_1', state: 'pending' })
    ])
    expect(refusal.data.nextSteps).toContain(
      'orca orchestration gate-resolve --id gate_1 --resolution <text> --json'
    )
  })

  it('records a missing historical process identity instead of refusing to retire', async () => {
    const { run, dispatch } = await settled()
    h.db.db.prepare('UPDATE dispatch_contexts SET host_scope = NULL WHERE id = ?').run(dispatch)
    const probe = vi.spyOn(h.runtime, 'inspectTerminalProcessIncarnationLiveness')

    const receipt = receiptOf(await retire(run))

    expect(receipt).toMatchObject({
      coordinatorState: 'retired',
      unidentifiedProcesses: { dispatchIds: [dispatch], resourceIds: [] }
    })
    expect(probe).not.toHaveBeenCalled()
  })

  it('names the pending mutation receipt instead of a bare refusal', async () => {
    const run = await h.create()
    h.db.beginMutationReceipt({
      callerFingerprint: 'unknown',
      requestId: 'req_unknown',
      method: 'orchestration.workerStart',
      payloadHash: 'hash'
    })

    const refusal = errorOf(await retire(run))

    expect(refusal.message).toContain(
      'orca orchestration request-show --request req_unknown --json'
    )
    expect(h.db.getMutationReceipt('unknown', 'req_unknown')?.state).toBe('pending')
  })

  it('retires a Run with no surface left, without any acknowledgement, and records none when the flag is passed anyway', async () => {
    // The deadlock this file exists for, stated as a positive case: liveness is never the decision,
    // so a live process neither blocks retirement nor makes the new residual gate fire on its own.
    const { run, dispatch } = await settled()
    insertResource(dispatch, { release_state: 'released', ownership_state: 'released' })
    processLiveness('live')

    const receipt = receiptOf(await retire(run))

    expect(receipt).toMatchObject({
      coordinatorState: 'retired',
      residualTerminals: [],
      residualTerminalsSummary: { total: 0, retained: 0, neverReleased: 0 },
      residualAcceptance: null
    })
    expect(receipt.processLiveness).toEqual([
      expect.objectContaining({ dispatchId: dispatch, verdict: 'live' })
    ])

    // `acceptedResidualTerminals: 0` read as "accepted something" on a Run that had no gap, so the
    // flag is recorded as an explicit `null` rather than an empty acceptance — on a fresh Run, since
    // the first one is already retired.
    const second = await settled()
    insertResource(second.dispatch, { release_state: 'released', ownership_state: 'released' })
    const withFlag = receiptOf(await retire(second.run, COORD, 1, 'passed out of habit'))
    expect(withFlag.residualTerminalsSummary.total).toBe(0)
    expect(withFlag.residualAcceptance).toBeNull()
  })

  it('retires a Run whose Worker was released normally, without asking to accept a residual', async () => {
    // The ordinary shape this gate used to refuse (R9 M1). `worker-release` settles the resource row
    // to `released`/`released` and never clears `worker_dispatches.agent_terminal_handle`, so the
    // Worker row outlives its own release. Reading that leftover handle as an `unrecorded` residual
    // refused a Run that had done exactly the right thing, and the receipt then recorded a surface
    // that had been released as `never_released`.
    const { run, dispatch } = await settled()
    insertStartedWorker(dispatch)
    stubReleaseHost()

    expect(
      resultOf(await h.call('orchestration.workerRelease', { dispatch }, COORD))
    ).toMatchObject({
      dispatchId: dispatch,
      state: 'released',
      processAction: 'closed_agent_terminal'
    })
    // Both facts at once: the release landed, and it left the handle behind.
    expect(h.db.getWorkerTerminalResourceByOwner(dispatch)).toMatchObject({
      release_state: 'released',
      ownership_state: 'released'
    })
    expect(h.db.getWorkerDispatch(dispatch)?.agent_terminal_handle).toBe(WORKER)

    const receipt = receiptOf(await retire(run))

    expect(receipt).toMatchObject({
      coordinatorState: 'retired',
      residualTerminals: [],
      residualTerminalsSummary: { total: 0, retained: 0, neverReleased: 0 },
      residualAcceptance: null
    })
    // And the receipt carries no opposite-of-fact record of the surface it released.
    expect(JSON.stringify(receipt)).not.toMatch(/never_released|"unrecorded"/)
  })

  /** What a `worker-start` leaves when the agent never became ready (issue #172).
   *
   * The terminal custody row is written at creation, the Worker row names that handle, and then the
   * real settlement runs: dispatch/worker/task all become `failed`, and `recordFailedStartDispatchIdentity`
   * copies the pane identity onto the Dispatch context so a release can still match it.
   */
  function failStart(dispatch: string) {
    insertWorker(dispatch, 'starting')
    h.db.db
      .prepare('UPDATE worker_dispatches SET agent_terminal_handle = ? WHERE dispatch_id = ?')
      .run(WORKER, dispatch)
    insertResource(dispatch, { release_state: 'not_requested', ownership_state: 'owned' })
    h.db.failWorkerStart(dispatch, 'agent_readiness', 'Agent did not become ready (idle).')
  }

  it('refuses a Run whose failed Worker start still owns its terminal, and retires it after worker-release', async () => {
    // Issue #172 (peer-swarm): a `worker-start` that answers `state != ready` still created a
    // terminal, and the native design deliberately leaves that cleanup to `worker-release`
    // (`failed-worker-start-teardown.ts`). Both halves matter to the peer controller: settlement
    // alone does not clear the residual, and a release is what makes the Run retirable without
    // accepting anything.
    const run = await h.create()
    const dispatch = await h.dispatch(run)
    failStart(dispatch)
    stubReleaseHost()
    processLiveness('exited')

    // Settlement is not the blocker — dispatch, worker and task are all `failed` after the start
    // failed — so the refusal names exactly one thing: the owned, never-released terminal.
    expect(h.db.getDispatchContextById(dispatch)?.status).toBe('failed')
    expect(h.db.getWorkerDispatch(dispatch)?.state).toBe('failed')
    expect(h.db.getTask(h.db.getDispatchContextById(dispatch)!.task_id!)?.status).toBe('failed')
    const blocked = errorOf(await retire(run))
    expect(blocked.code).toBe('strict_coordinator_required')
    expect(blocked.data.blockers).toEqual([
      expect.objectContaining({ kind: 'resource', id: dispatch, state: 'not_requested' })
    ])
    expect(blocked.data.nextSteps?.some((step) => step.includes('worker-release'))).toBe(true)

    expect(
      resultOf(await h.call('orchestration.workerRelease', { dispatch }, COORD))
    ).toMatchObject({ dispatchId: dispatch, state: 'released' })

    const receipt = receiptOf(await retire(run))
    expect(receipt).toMatchObject({
      runId: run,
      coordinatorState: 'retired',
      residualTerminals: [],
      residualTerminalsSummary: { total: 0, retained: 0, neverReleased: 0 },
      residualAcceptance: null
    })
  })

  it('keeps a Run with a never-released failed start blocked, and treats acceptance as the caller is decision', async () => {
    // The other half of #172: a controller that cannot release the surface must leave the Run
    // unretired. Acceptance is possible natively, but it is an explicit decision the caller records
    // — the peer controller deliberately does not take it on the Run's behalf, so this pins that
    // the refusal (not a silent acceptance) is what a caller without one gets.
    const run = await h.create()
    const dispatch = await h.dispatch(run)
    failStart(dispatch)
    processLiveness('exited')

    const blocked = errorOf(await retire(run))
    expect(blocked.code).toBe('strict_coordinator_required')
    expect(blocked.data.blockers).toEqual([
      expect.objectContaining({ kind: 'resource', id: dispatch, state: 'not_requested' })
    ])

    const accepted = receiptOf(await retire(run, COORD, 1, 'accepted for the test'))
    expect(accepted.residualAcceptance).toEqual({
      reason: 'accepted for the test',
      acceptedResidualTerminals: 1
    })
    // Even accepted, the receipt counts the surface as never released: acceptance records the gap,
    // it does not become a release.
    expect(accepted.residualTerminalsSummary).toEqual({
      total: 1,
      retained: 0,
      neverReleased: 1
    })
  })

  it('refuses a surface whose release never ran, counts it once, and records the accepted gap as neverReleased', async () => {
    // The reverse of the case above: an unreleased resource row is a real gap, and the Worker row
    // that also names its handle must not turn it into two entries (or into `unrecorded`).
    // `not_requested` is the schema default and the most common leftover: nobody ever asked the
    // release, so this is a gap rather than a decision. It has to read differently from `retained`.
    const { run, dispatch } = await settled()
    insertStartedWorker(dispatch)
    processLiveness('live')

    const refusal = errorOf(await retire(run))

    expect(refusal.code).toBe('strict_coordinator_required')
    // One terminal, named once — not a resource row plus a Worker row naming the same handle.
    expect(refusal.message).toContain('1 terminal(s) behind')
    expect(refusal.data.blockers).toEqual([
      expect.objectContaining({
        kind: 'resource',
        id: dispatch,
        state: 'not_requested',
        resourceId: `res_${dispatch}`
      })
    ])
    expect(refusal.message).toContain('--accept-residuals')
    expect(h.db.getRun(run)?.consumer_generation).toBe(1)

    const receipt = receiptOf(await retire(run, COORD, 1, 'pane predates the release tooling'))
    expect(receipt.residualTerminals).toHaveLength(1)
    const [residual] = receipt.residualTerminals
    expect(residual).toMatchObject({
      dispatchId: dispatch,
      releaseState: 'not_requested',
      settlement: 'never_released'
    })
    expect(residual!.settlement).toBe('never_released')
    expect(receipt.residualTerminalsSummary).toEqual({ total: 1, retained: 0, neverReleased: 1 })
    expect(receipt.residualAcceptance).toEqual({
      reason: 'pane predates the release tooling',
      acceptedResidualTerminals: 1
    })
    // The accepted gap still carries the action a human can run, and never a bare close as a
    // substitute for the release that never happened.
    expect(residual!.ownerAction).toContain('No release ever reached this surface')
    expect(residual!.ownerAction).toContain(`orca terminal close --terminal ${WORKER}`)
    expect(residual!.ownerAction).toContain('never a release substitute')
    expect(fencedSteps(residual!.nextSteps)).toEqual([])
  })

  it('does not let a released Worker hide an unrecorded one whose terminal is still mounted', async () => {
    const run = await h.create()
    const released = await h.dispatch(run)
    const unrecorded = await h.dispatch(run, OTHER)
    await settleDispatch(released)
    await settleDispatch(unrecorded, OTHER)
    insertStartedWorker(released)
    stubReleaseHost()
    expect(
      resultOf(await h.call('orchestration.workerRelease', { dispatch: released }, COORD)).state
    ).toBe('released')
    // No resource row at all, and a terminal the host still reports live.
    insertStartedWorker(unrecorded, OTHER)
    processLiveness('live')

    const refusal = errorOf(await retire(run))

    expect(refusal.data.blockers).toEqual([
      expect.objectContaining({ kind: 'resource', id: unrecorded, state: 'unrecorded' })
    ])
    const receipt = receiptOf(await retire(run, COORD, 1, 'legacy dispatch kept no resource row'))
    expect(receipt.residualTerminals).toHaveLength(1)
    expect(receipt.residualTerminals[0]).toMatchObject({
      dispatchId: unrecorded,
      resourceId: null,
      // The Worker row's own handle: the residual has to name the pane, not just the Dispatch.
      terminalHandle: OTHER,
      releaseState: 'unrecorded',
      retainedReason: null,
      settlement: 'never_released'
    })
    expect(receipt.residualTerminalsSummary).toEqual({ total: 1, retained: 0, neverReleased: 1 })
    // A row with no resource row at all still carries the action a human can run.
    expect(receipt.residualTerminals[0]!.ownerAction).toContain('orca terminal close --terminal')
  })

  it('does not report a Dispatch whose terminal was handed on to another Dispatch', async () => {
    const run = await h.create()
    const origin = await h.dispatch(run)
    const owner = await h.dispatch(run, OTHER)
    await settleDispatch(origin)
    await settleDispatch(owner, OTHER)
    // Adopting a reused terminal rewrites the resource row's owner and remembers the previous one;
    // it clears no `agent_terminal_handle`, so both Worker rows name the same pane.
    insertStartedWorker(origin)
    insertWorker(owner, 'succeeded')
    h.db.db
      .prepare('UPDATE worker_dispatches SET agent_terminal_handle = ? WHERE dispatch_id = ?')
      .run(WORKER, owner)
    h.db.db
      .prepare(
        'UPDATE worker_terminal_resources SET owner_dispatch_id = ?, prior_owner_dispatch_ids = ? WHERE id = ?'
      )
      .run(owner, JSON.stringify([origin]), `res_${origin}`)
    processLiveness('live')

    const refusal = errorOf(await retire(run))

    // The pane is still unreleased — but once, under the Dispatch that owns it now.
    expect(refusal.message).toContain('1 terminal(s) behind')
    expect(refusal.data.blockers).toEqual([
      expect.objectContaining({ kind: 'resource', id: owner, state: 'not_requested' })
    ])
    const receipt = receiptOf(await retire(run, COORD, 1, 'reused pane still under review'))
    expect(receipt.residualTerminals).toHaveLength(1)
    expect(receipt.residualTerminals[0]).toMatchObject({ dispatchId: owner })
  })

  it('names an enumerating command that actually lists the residual it refused', async () => {
    const { run, dispatch } = await settled()
    insertResource(dispatch, { release_state: 'not_requested', ownership_state: 'owned' })
    insertWorker(dispatch, 'succeeded')
    processLiveness('live')

    const refusal = errorOf(await retire(run))

    // R9 M2, measured rather than described: `--terminal-state retained` is blind to a
    // `not_requested` row, which `worker-list` derives as `reclaimable` — so the refusal used to
    // send the reader to a command that returned nothing.
    const retainedOnly = resultOf(
      await h.call('orchestration.workerList', { run, terminalState: 'retained' }, COORD)
    )
    expect(retainedOnly.workers).toEqual([])

    const [enumerate] = refusal.data.nextSteps!
    expect(enumerate).toBe(`orca orchestration worker-list --run ${run} --json`)
    const enumerated = resultOf(await h.call('orchestration.workerList', { run }, COORD))
    expect(enumerated.workers).toEqual([
      expect.objectContaining({ dispatchId: dispatch, terminalState: 'reclaimable' })
    ])
  })

  it('refuses a blank --accept-residuals reason instead of storing it', async () => {
    const { run, dispatch } = await settled()
    insertResource(dispatch, {
      release_state: 'retained',
      ownership_state: 'user_owned',
      retained_reason: 'user_takeover'
    })

    const blank = errorOf(await retire(run, COORD, 1, '   '))

    // An audit record of a decision nobody made: `OptionalString` already drops "", this is space.
    expect(blank.code).toBe('invalid_argument')
    expect(blank.message).toContain('records nothing')
    expect(h.db.getRun(run)?.consumer_generation).toBe(1)
  })

  it('names the dispatch instead of a handle when the record carries none', () => {
    // Legacy rows can carry no handle at all, and the action must still be followable: resolve the
    // pane from the read, then close it. Asserting the text directly because the columns that feed
    // it are NOT NULL today, so no INSERT can reach this branch.
    const text = retiredResidualOwnerAction('run_1', {
      dispatchId: 'ctx_nohandle',
      resourceId: null,
      terminalHandle: null,
      releaseState: 'unrecorded',
      retainedReason: null,
      settlement: 'never_released'
    })
    expect(text).toContain('the surface owned by dispatch ctx_nohandle')
    expect(text).toContain('orca terminal close --terminal <handle>')
    expect(text).toContain('orca orchestration worker-show --dispatch ctx_nohandle --json')
    expect(text).toContain('No release ever reached this surface')
    expect(text).toContain('never be run to make a Dispatch look released')
  })
})
