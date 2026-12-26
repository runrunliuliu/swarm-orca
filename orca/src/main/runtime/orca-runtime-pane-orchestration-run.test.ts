import { describe, expect, it } from 'vitest'
import { OrcaRuntimeWithPaneOrchestrationRun } from './orca-runtime-pane-orchestration-run'
import { OrchestrationDb } from './orchestration/db/orchestration-db'
import type { RuntimeTerminalCreate } from '../../shared/runtime-types'

// Issue #237 direction D: `createPaneOrchestrationRun` is the runtime half of `--orchestrate`.
// It is invoked only by the `terminal.create` / `terminal.createAgentSession` RPC handlers after a
// fresh agent pane exists; worker and dispatch spawn paths call `createTerminal` /
// `createAgentSession` directly and never reach it, so they cannot mint `auto_pane` Runs.

const PANE_KEY = 'tab_1:11111111-1111-4111-8111-111111111111'

function makeTerminal(overrides: Partial<RuntimeTerminalCreate> = {}): RuntimeTerminalCreate {
  return {
    handle: 'term_pane',
    tabId: 'tab_1',
    paneKey: PANE_KEY,
    worktreeId: 'wt_1',
    title: 'agy-peer',
    surface: 'background',
    ...overrides
  }
}

function makeRuntime(db: OrchestrationDb) {
  return {
    getOrchestrationDb: () => db,
    getExistingOrchestrationDb: () => db,
    handles: new Map(),
    handleByPtyId: new Map<string, string>(),
    ptysById: new Map(),
    leaves: new Map()
  }
}

// Why not listRuns: Phase 2 hides unpromoted auto_pane Runs from it, so existence is counted raw.
function autoPaneRunCount(db: OrchestrationDb) {
  return (
    db.db.prepare("SELECT COUNT(*) AS n FROM runs WHERE kind = 'auto_pane'").get() as {
      n: number
    }
  ).n
}

function bind(
  runtime: ReturnType<typeof makeRuntime>,
  terminal: RuntimeTerminalCreate
): Promise<RuntimeTerminalCreate> {
  return OrcaRuntimeWithPaneOrchestrationRun.prototype.createPaneOrchestrationRun.call(
    runtime as never,
    terminal
  )
}

describe('createPaneOrchestrationRun', () => {
  it('binds a fresh agent pane to a new auto_pane Run', async () => {
    const db = new OrchestrationDb(':memory:')
    const result = await bind(makeRuntime(db), makeTerminal())

    expect(result.orchestrationRunId).toMatch(/^run_/)
    const run = db.getRun(result.orchestrationRunId as string)
    expect(run).toMatchObject({
      kind: 'auto_pane',
      coordinator_handle: 'term_pane',
      coordinator_pane_key: PANE_KEY
    })
  })

  it('is idempotent: a replayed create returns the same Run, not a second one', async () => {
    const db = new OrchestrationDb(':memory:')
    const runtime = makeRuntime(db)
    const terminal = makeTerminal()

    const first = await bind(runtime, terminal)
    const second = await bind(runtime, terminal)

    expect(second.orchestrationRunId).toBe(first.orchestrationRunId)
    expect(autoPaneRunCount(db)).toBe(1)
  })

  it('skips a reattached pane: binding is a self-claim, never imposed on an existing pane', async () => {
    const db = new OrchestrationDb(':memory:')
    const terminal = makeTerminal({ isReattach: true })

    const result = await bind(makeRuntime(db), terminal)

    expect(result).toBe(terminal)
    expect(result.orchestrationRunId).toBeUndefined()
    expect(autoPaneRunCount(db)).toBe(0)
  })

  it('resolves paneKey from the PTY record when the create result lacks it', async () => {
    const db = new OrchestrationDb(':memory:')
    const runtime = makeRuntime(db)
    runtime.handles.set('term_pane', { ptyId: 'pty_1' } as never)
    runtime.ptysById.set('pty_1', { paneKey: PANE_KEY } as never)
    const terminal = makeTerminal({ paneKey: null, ptyId: null })

    const result = await bind(runtime, terminal)

    expect(result.orchestrationRunId).toBeDefined()
    expect(db.getRun(result.orchestrationRunId as string)).toMatchObject({
      coordinator_pane_key: PANE_KEY
    })
  })

  it('leaves the terminal untouched when no pane identity resolves', async () => {
    const db = new OrchestrationDb(':memory:')
    const terminal = makeTerminal({ paneKey: null, ptyId: null })

    const result = await bind(makeRuntime(db), terminal)

    expect(result).toBe(terminal)
    expect(autoPaneRunCount(db)).toBe(0)
  })

  it('yields to an active dispatch on the pane instead of minting a competing Run', async () => {
    const db = new OrchestrationDb(':memory:')
    const coord = db.createRun({
      objective: 'coord',
      coordinatorHandle: 'term_coord',
      coordinatorPaneKey: null
    })
    const task = db.createTask({ runId: coord.id, spec: 'worker task' })
    db.createDispatchContext({
      taskId: task.id,
      assigneeHandle: 'term_worker',
      assigneePaneKey: PANE_KEY,
      creator: { kind: 'system' },
      maxDepth: Number.MAX_SAFE_INTEGER
    })

    const result = await bind(makeRuntime(db), makeTerminal())

    expect(result.orchestrationRunId).toBeUndefined()
    expect(autoPaneRunCount(db)).toBe(0)
  })

  it('mints a fresh Run when the pane’s previous auto Run was retired', async () => {
    const db = new OrchestrationDb(':memory:')
    const stale = db.createRun({
      objective: 'stale',
      coordinatorHandle: 'term_old',
      coordinatorPaneKey: PANE_KEY,
      kind: 'auto_pane'
    })
    db.retireUnpromotedAutoPaneRun(stale.id)

    const result = await bind(makeRuntime(db), makeTerminal())

    expect(result.orchestrationRunId).toMatch(/^run_/)
    expect(result.orchestrationRunId).not.toBe(stale.id)
  })
})

describe('ensurePaneOrchestrationRun (#237 Phase 3)', () => {
  function ensure(
    runtime: ReturnType<typeof makeRuntime>,
    paneKey: string
  ): Promise<string | null> {
    return OrcaRuntimeWithPaneOrchestrationRun.prototype.ensurePaneOrchestrationRun.call(
      runtime as never,
      { paneKey, title: 'codex' }
    )
  }

  it('binds a paneKey to a new auto_pane Run without a terminal handle', async () => {
    const db = new OrchestrationDb(':memory:')
    const runId = await ensure(makeRuntime(db), PANE_KEY)

    expect(runId).toMatch(/^run_/)
    expect(db.getRun(runId as string)).toMatchObject({
      kind: 'auto_pane',
      coordinator_handle: null,
      coordinator_pane_key: PANE_KEY
    })
  })

  it('is idempotent per pane and reuses a live existing Run', async () => {
    const db = new OrchestrationDb(':memory:')
    const runtime = makeRuntime(db)

    const first = await ensure(runtime, PANE_KEY)
    const second = await ensure(runtime, PANE_KEY)

    expect(second).toBe(first)
    expect(autoPaneRunCount(db)).toBe(1)
  })

  it('does not resurrect a retired Run bound to the same paneKey', async () => {
    const db = new OrchestrationDb(':memory:')
    const runtime = makeRuntime(db)
    const stale = db.createRun({
      objective: 'stale',
      coordinatorHandle: null,
      coordinatorPaneKey: PANE_KEY,
      kind: 'auto_pane'
    })
    db.retireUnpromotedAutoPaneRun(stale.id)

    const runId = await ensure(runtime, PANE_KEY)

    expect(runId).not.toBe(stale.id)
    expect(db.getRunRaw(stale.id)?.retired_at).not.toBeNull()
    expect(db.getRun(runId as string)?.retired_at).toBeNull()
  })

  it('returns null when the paneKey already owns an active dispatch', async () => {
    const db = new OrchestrationDb(':memory:')
    const coord = db.createRun({
      objective: 'coord',
      coordinatorHandle: 'term_coord',
      coordinatorPaneKey: null
    })
    const task = db.createTask({ runId: coord.id, spec: 'worker task' })
    db.createDispatchContext({
      taskId: task.id,
      assigneeHandle: 'term_worker',
      assigneePaneKey: PANE_KEY,
      creator: { kind: 'system' },
      maxDepth: Number.MAX_SAFE_INTEGER
    })

    const runId = await ensure(makeRuntime(db), PANE_KEY)

    expect(runId).toBeNull()
    expect(autoPaneRunCount(db)).toBe(0)
  })
})

describe('reconcileBoundRunPaneKeyForPty (#585)', () => {
  const REMINTED_PANE_KEY = 'tab_fg:22222222-2222-4222-8222-222222222222'

  function reconcile(
    runtime: ReturnType<typeof makeRuntime>,
    ptyId: string,
    previousPaneKey: string | null,
    nextPaneKey: string | null
  ): void {
    OrcaRuntimeWithPaneOrchestrationRun.prototype.reconcileBoundRunPaneKeyForPty.call(
      runtime as never,
      ptyId,
      previousPaneKey,
      nextPaneKey
    )
  }

  it('moves the Run bound to the pty handle onto the re-minted pane key', () => {
    const db = new OrchestrationDb(':memory:')
    const runtime = makeRuntime(db)
    runtime.handleByPtyId.set('pty_agy', 'term_pane')
    runtime.ptysById.set('pty_agy', { paneKey: PANE_KEY } as never)
    const run = db.createRun({
      objective: 'pane mailbox',
      coordinatorHandle: 'term_pane',
      coordinatorPaneKey: PANE_KEY,
      kind: 'auto_pane'
    })

    reconcile(runtime, 'pty_agy', PANE_KEY, REMINTED_PANE_KEY)

    expect(db.getRunRaw(run.id)?.coordinator_pane_key).toBe(REMINTED_PANE_KEY)
  })

  it('is a no-op when the graph repeats the same pane key', () => {
    const db = new OrchestrationDb(':memory:')
    const runtime = makeRuntime(db)
    runtime.handleByPtyId.set('pty_agy', 'term_pane')
    const run = db.createRun({
      objective: 'pane mailbox',
      coordinatorHandle: 'term_pane',
      coordinatorPaneKey: PANE_KEY,
      kind: 'auto_pane'
    })

    reconcile(runtime, 'pty_agy', PANE_KEY, PANE_KEY)

    expect(db.getRunRaw(run.id)?.coordinator_pane_key).toBe(PANE_KEY)
  })
})

describe('auto_pane run retirement (#237 Phase 2)', () => {
  function paneKeysFor(
    runtime: ReturnType<typeof makeRuntime>,
    target: { kind: 'tab'; tabId: string } | { kind: 'pane'; tabId: string; leafId: string }
  ): string[] {
    return OrcaRuntimeWithPaneOrchestrationRun.prototype.paneKeysForTerminalSurfaceClose.call(
      runtime as never,
      target
    )
  }

  function retireFor(
    runtime: ReturnType<typeof makeRuntime>,
    paneKeys: string[],
    ptyIds: string[] = []
  ): void {
    OrcaRuntimeWithPaneOrchestrationRun.prototype.retireAutoPaneRunsForClosedSurface.call(
      runtime as never,
      paneKeys,
      ptyIds
    )
  }

  it('collects the paneKey of leaves under a tab or pane close target', async () => {
    const db = new OrchestrationDb(':memory:')
    const runtime = makeRuntime(db)
    await bind(runtime, makeTerminal())
    runtime.leaves.set('leaf_1', {
      tabId: 'tab_1',
      leafId: 'leaf_1',
      ptyId: 'pty_1',
      worktreeId: 'wt_1'
    } as never)
    runtime.ptysById.set('pty_1', { paneKey: PANE_KEY } as never)

    expect(paneKeysFor(runtime, { kind: 'pane', tabId: 'tab_1', leafId: 'leaf_1' })).toEqual([
      PANE_KEY
    ])
    expect(paneKeysFor(runtime, { kind: 'tab', tabId: 'tab_1' })).toEqual([PANE_KEY])
    expect(paneKeysFor(runtime, { kind: 'tab', tabId: 'tab_other' })).toEqual([])
    expect(paneKeysFor(runtime, { kind: 'pane', tabId: 'tab_1', leafId: 'leaf_gone' })).toEqual([])
  })

  it('retires the pane auto run on close and leaves manual/promoted runs alone', async () => {
    const db = new OrchestrationDb(':memory:')
    const runtime = makeRuntime(db)
    const auto = await bind(runtime, makeTerminal())
    const autoRunId = auto.orchestrationRunId as string
    const manual = db.createRun({
      objective: 'manual run',
      coordinatorHandle: 'term_manual',
      coordinatorPaneKey: 'tab_manual:44444444-4444-4444-8444-444444444444'
    })
    const promoted = db.createRun({
      objective: 'promoted auto run',
      coordinatorHandle: 'term_promoted',
      coordinatorPaneKey: 'tab_promoted:55555555-5555-4555-8555-555555555555',
      kind: 'auto_pane'
    })
    db.createTask({ runId: promoted.id, spec: 'real work' })

    // Every pane key goes through the retire predicate; only the unpromoted auto run may fall.
    retireFor(runtime, [
      PANE_KEY,
      'tab_manual:44444444-4444-4444-8444-444444444444',
      'tab_promoted:55555555-5555-4555-8555-555555555555'
    ])

    expect(db.getRunRaw(autoRunId)?.retired_at).not.toBeNull()
    expect(db.getRunRaw(manual.id)?.retired_at).toBeNull()
    expect(db.getRunRaw(promoted.id)?.retired_at).toBeNull()
    expect(db.getRunRaw(autoRunId)?.coordinator_pane_key).toBeNull()
  })
})
