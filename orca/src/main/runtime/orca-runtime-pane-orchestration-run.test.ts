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
    handles: new Map(),
    ptysById: new Map()
  }
}

function autoPaneRuns(db: OrchestrationDb) {
  return db.listRuns({ limit: 100 }).runs.filter((run) => run.kind === 'auto_pane')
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
    expect(autoPaneRuns(db)).toHaveLength(1)
  })

  it('skips a reattached pane: binding is a self-claim, never imposed on an existing pane', async () => {
    const db = new OrchestrationDb(':memory:')
    const terminal = makeTerminal({ isReattach: true })

    const result = await bind(makeRuntime(db), terminal)

    expect(result).toBe(terminal)
    expect(result.orchestrationRunId).toBeUndefined()
    expect(autoPaneRuns(db)).toHaveLength(0)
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
    expect(autoPaneRuns(db)).toHaveLength(0)
  })
})
