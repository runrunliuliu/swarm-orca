import { expect, vi } from 'vitest'
import { ORCHESTRATION_METHODS } from '../../orchestration'
import { eraseRpcMethods, type RpcContext } from '../../../core'
import { OrchestrationDb } from '../../../../orchestration/db'
import { OrcaRuntimeService } from '../../../../orca-runtime'
import type { TuiAgent } from '../../../../../../shared/tui-agent'

type WorkerStartOptions = { terminal?: string; agent?: TuiAgent }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function isWorkerStartResult(value: unknown): value is { state: 'ready'; dispatchId: string } {
  return (
    typeof value === 'object' &&
    value !== null &&
    'state' in value &&
    value.state === 'ready' &&
    'dispatchId' in value &&
    typeof value.dispatchId === 'string'
  )
}

export function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((promiseResolve) => {
    resolve = promiseResolve
  })
  return { promise, resolve }
}

/** The handle every case launches and claims against. */
export const WORKER_HANDLE = 'term_worker'

/** The sentence a pre-`discovery` build wrote for a terminal no renderer could adopt. */
export const UNDISCOVERABLE_WARNING =
  `Terminal ${WORKER_HANDLE} is running, but Orca could not make it discoverable. ` +
  `Run \`orca terminal focus --terminal ${WORKER_HANDLE}\` to reveal and focus it.`

/** One creation effect, in the shape `worker-topology` persists it. */
export function terminalEffect(extra: Record<string, unknown> = {}): unknown {
  return { kind: 'terminal', role: 'agent', action: 'created', id: WORKER_HANDLE, ...extra }
}

/** What `worker-topology` records when no renderer could adopt the terminal into a tab. */
export function undiscoverableSurface(): unknown {
  return terminalEffect({
    surface: 'background',
    warning: UNDISCOVERABLE_WARNING,
    discovery: {
      discoverable: false,
      reason: 'no_renderer',
      closeCommand: `orca terminal close --terminal ${WORKER_HANDLE}`
    }
  })
}

/**
 * What a release case reads off a `workerRelease` receipt.
 *
 * Spelled structurally, and checked in `isWorkerReleaseReceipt` rather than asserted: `call`
 * answers `unknown` on purpose (it is the transport, not the handler), so a case that wants the
 * verdict has to prove the two fields every case reads are there. A renamed field then fails the
 * case that reads it instead of silently matching `undefined`.
 */
export type WorkerReleaseReceiptFacts = {
  state: string
  processAction: string
  reason?: string
  recovery?: string
  archive: unknown
}

export function isWorkerReleaseReceipt(value: unknown): value is WorkerReleaseReceiptFacts {
  if (!isRecord(value)) {
    return false
  }
  const { state, processAction, reason, recovery } = value
  return (
    typeof state === 'string' &&
    typeof processAction === 'string' &&
    (reason === undefined || typeof reason === 'string') &&
    (recovery === undefined || typeof recovery === 'string')
  )
}

/** `orchestration.workerRelease` answered with a receipt, or this throws. */
export async function workerReleaseReceipt(
  harness: Pick<OrchestrationWorkerReleaseHarness, 'call'>,
  params: Record<string, unknown>
): Promise<WorkerReleaseReceiptFacts> {
  const receipt = await harness.call('orchestration.workerRelease', params)
  if (!isWorkerReleaseReceipt(receipt)) {
    throw new Error(`workerRelease answered without a receipt: ${JSON.stringify(receipt)}`)
  }
  return receipt
}

export type OrchestrationWorkerReleaseHarness = {
  setup: () => void
  cleanup: () => void
  call: (
    name: string,
    params: Record<string, unknown>,
    context?: Partial<RpcContext>
  ) => Promise<unknown>
  startWorker: (options?: WorkerStartOptions) => Promise<{ taskId: string; dispatchId: string }>
  settle: (taskId: string, dispatchId: string, outcome: 'succeeded' | 'failed') => void
  startSettledWorker: (
    outcome?: 'succeeded' | 'failed',
    options?: WorkerStartOptions
  ) => Promise<{ taskId: string; dispatchId: string }>
  /** Replaces `worker_dispatches.effects`, which is what the release decision reads back. */
  recordEffects: (dispatchId: string, effects: unknown[]) => void
  /** Rewrites the row into the `user_owned / retained / user_takeover` shape an old build left. */
  recordLegacyTakeover: (
    dispatchId: string,
    retainedReason?: 'user_takeover' | 'user_takeover_adopted'
  ) => void
  deferred: typeof deferred
  coordinatorPaneKey: string
  workerPaneKey: string
  readonly db: OrchestrationDb
  readonly runtime: OrcaRuntimeService
  readonly activeRunId: string
  readonly inspectProcessLiveness: ReturnType<typeof vi.fn>
}

export function createOrchestrationWorkerReleaseHarness(): OrchestrationWorkerReleaseHarness {
  let db: OrchestrationDb
  let dbOpen = false
  let runtime: OrcaRuntimeService
  let ctx: RpcContext
  let activeRunId: string
  let inspectProcessLiveness: ReturnType<typeof vi.fn>

  const coordinatorPaneKey = 'tab_coord:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const workerPaneKey = 'tab_worker:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

  function setup(): void {
    db = new OrchestrationDb(':memory:')
    dbOpen = true
    runtime = new OrcaRuntimeService()
    runtime.setOrchestrationDb(db)
    inspectProcessLiveness = vi.fn().mockResolvedValue('live')
    ;(
      runtime as unknown as {
        inspectTerminalProcessIncarnationLiveness: typeof inspectProcessLiveness
      }
    ).inspectTerminalProcessIncarnationLiveness = inspectProcessLiveness
    vi.spyOn(runtime, 'getTerminalPaneKey').mockImplementation((handle) =>
      handle === 'term_coord'
        ? coordinatorPaneKey
        : handle === 'term_worker' || handle === 'term_reminted'
          ? workerPaneKey
          : null
    )
    vi.spyOn(runtime, 'getTerminalProcessIncarnation').mockImplementation((handle) =>
      handle === 'term_worker' || handle === 'term_reminted' ? 'runtime_test:term_worker:1' : null
    )
    vi.spyOn(runtime, 'getOrchestrationDispatchAuthority').mockImplementation((handle) =>
      handle === 'term_worker' || handle === 'term_reminted'
        ? ({
            terminalHandle: handle,
            paneKey: workerPaneKey,
            processIncarnation: 'runtime_test:term_worker:1',
            hostScope: { kind: 'local', hostId: 'local' }
          } as never)
        : null
    )
    vi.spyOn(runtime, 'validateOrchestrationAgentLauncher').mockImplementation(() => {})
    vi.spyOn(runtime, 'showTerminal').mockImplementation(
      async (handle) => ({ handle, worktreeId: 'repo::worktree', status: 'running' }) as never
    )
    vi.spyOn(runtime, 'showManagedTerminalWorkspace').mockResolvedValue({
      id: 'repo::worktree'
    } as never)
    vi.spyOn(runtime, 'createTerminal').mockResolvedValue({
      handle: 'term_worker',
      worktreeId: 'repo::worktree',
      title: 'worker'
    })
    vi.spyOn(runtime, 'waitForTerminal').mockResolvedValue({
      handle: 'term_worker',
      condition: 'tui-idle',
      satisfied: true,
      status: 'running',
      exitCode: null
    })
    vi.spyOn(runtime, 'getTerminalOrchestrationCliCommand').mockReturnValue('orca')
    vi.spyOn(runtime, 'sendTerminalAgentPrompt').mockResolvedValue({
      handle: 'term_worker',
      accepted: true,
      bytesWritten: 1
    })
    vi.spyOn(runtime, 'isTerminalRunningAgent').mockResolvedValue(true)
    vi.spyOn(runtime, 'getExactWorkerProviderSession').mockReturnValue(null)
    vi.spyOn(runtime, 'readTerminal').mockResolvedValue({
      handle: 'term_worker',
      status: 'running',
      tail: ['worker output line 1', 'worker output line 2'],
      truncated: false,
      nextCursor: '2'
    })
    vi.spyOn(runtime, 'closeTerminal').mockResolvedValue({
      handle: 'term_worker',
      tabId: 'tab-worker',
      ptyKilled: true
    } as never)
    vi.spyOn(runtime, 'notifyMessageArrived').mockImplementation(() => {})
    activeRunId = db.createRun({
      objective: 'Release test Run',
      coordinatorHandle: 'term_coord',
      coordinatorPaneKey
    }).id
    ctx = { runtime }
  }

  function cleanup(): void {
    if (dbOpen) {
      dbOpen = false
      db.close()
    }
    vi.restoreAllMocks()
  }

  function findMethod(name: string) {
    const method = eraseRpcMethods(ORCHESTRATION_METHODS).find((m) => m.name === name)
    if (!method) {
      throw new Error(`Method not found: ${name}`)
    }
    return method
  }

  async function call(
    name: string,
    params: Record<string, unknown>,
    context: Partial<RpcContext> = {}
  ) {
    const method = findMethod(name)
    const parsed = method.params ? method.params.parse(params) : undefined
    // `context` is how a case states what the *transport* established about its caller (a paired
    // phone's `clientKind`), which no param can express.
    return method.handler(parsed, { ...ctx, ...context })
  }

  async function startWorker(options: WorkerStartOptions = {}): Promise<{
    taskId: string
    dispatchId: string
  }> {
    const task = db.createTask({ spec: 'release fixture task', runId: activeRunId })
    const result = await call('orchestration.workerStart', {
      task: task.id,
      from: 'term_coord',
      ...(options.terminal ? { terminal: options.terminal } : { agent: options.agent ?? 'codex' })
    })
    if (!isWorkerStartResult(result)) {
      throw new Error('Expected worker-start to return a ready dispatch')
    }
    return { taskId: task.id, dispatchId: result.dispatchId }
  }

  function settle(taskId: string, dispatchId: string, outcome: 'succeeded' | 'failed'): void {
    const settlement = db.settleWorkerReport({
      taskId,
      dispatchId,
      outcome,
      result: `worker ${outcome}`
    })
    expect(settlement.action).toBe('settled')
  }

  async function startSettledWorker(
    outcome: 'succeeded' | 'failed' = 'succeeded',
    options: WorkerStartOptions = {}
  ): Promise<{ taskId: string; dispatchId: string }> {
    const worker = await startWorker(options)
    settle(worker.taskId, worker.dispatchId, outcome)
    return worker
  }

  function recordEffects(dispatchId: string, effects: unknown[]): void {
    db.db
      .prepare('UPDATE worker_dispatches SET effects = ? WHERE dispatch_id = ?')
      .run(JSON.stringify(effects), dispatchId)
  }

  function recordLegacyTakeover(
    dispatchId: string,
    retainedReason: 'user_takeover' | 'user_takeover_adopted' = 'user_takeover'
  ): void {
    const resource = db.getWorkerTerminalResourceByOwner(dispatchId)
    if (!resource) {
      throw new Error(`no worker terminal resource for ${dispatchId}`)
    }
    db.db
      .prepare(
        `UPDATE worker_terminal_resources
         SET ownership_state = 'user_owned', release_state = 'retained',
             retained_reason = ?, updated_at = datetime('now')
         WHERE id = ?`
      )
      .run(retainedReason, resource.id)
    // The takeover path deleted the archive it displaced; these rows still have no output stored.
    db.db.prepare('DELETE FROM worker_terminal_archives WHERE dispatch_id = ?').run(dispatchId)
  }

  return {
    setup,
    cleanup,
    call,
    startWorker,
    settle,
    startSettledWorker,
    recordEffects,
    recordLegacyTakeover,
    deferred,
    coordinatorPaneKey,
    workerPaneKey,
    get db() {
      return db
    },
    get runtime() {
      return runtime
    },
    get activeRunId() {
      return activeRunId
    },
    get inspectProcessLiveness() {
      return inspectProcessLiveness
    }
  }
}
