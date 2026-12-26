import { afterEach, describe, expect, it, vi } from 'vitest'
import { createOrchestrationRpcHarness } from '../rpc-test-harness'
import type { RuntimeTerminalCreate } from '../../../../../../shared/runtime-terminal-contracts'

// Issue #237 direction D, exercised end to end in-process: `createPaneOrchestrationRun` (what
// `terminal.create --orchestrate` / `createAgentSession {orchestrate:true}` invoke after a fresh
// agent pane exists) against the real RPC handlers and a real OrchestrationDb. What this cannot
// cover is the PTY itself — spawn, agent TUI readiness and pointer injection into a live pane —
// which only a deployed build can show.

const AGY_PANE_KEY = 'tab_agy:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const REMINTED_PANE_KEY = 'tab_fg:cccccccc-cccc-4ccc-8ccc-cccccccccccc'

function agentPaneTerminal(): RuntimeTerminalCreate {
  return {
    handle: 'term_agy',
    tabId: 'tab_agy',
    paneKey: AGY_PANE_KEY,
    worktreeId: 'wt_1',
    title: 'agy-peer',
    surface: 'background'
  }
}

describe('auto_pane Run mailbox (#237 direction D)', () => {
  const h = createOrchestrationRpcHarness()
  afterEach(() => h.cleanup())

  function setupPane() {
    const { db, runtime, ctx } = h.setup(false)
    vi.spyOn(runtime, 'getTerminalPaneKey').mockImplementation((handle) =>
      handle === 'term_agy' ? AGY_PANE_KEY : handle === 'term_a' ? 'tab_a:leaf_a' : null
    )
    vi.spyOn(runtime, 'getLiveTerminalPaneKey').mockImplementation((handle) =>
      runtime.getTerminalPaneKey(handle)
    )
    vi.spyOn(runtime, 'getTerminalProcessIncarnation').mockImplementation((handle) =>
      handle.startsWith('term_') ? `runtime_test:${handle}:1` : null
    )
    vi.spyOn(runtime, 'deliverPendingMessagesForHandle').mockImplementation(() => {})
    return { db, runtime, ctx }
  }

  it('gives an orchestrated pane a durable run: mailbox that term_ mail routes into', async () => {
    const { db, runtime, ctx } = setupPane()

    const terminal = await runtime.createPaneOrchestrationRun(agentPaneTerminal())
    const runId = terminal.orchestrationRunId as string
    expect(runId).toMatch(/^run_/)
    expect(db.getRun(runId)).toMatchObject({
      kind: 'auto_pane',
      coordinator_handle: 'term_agy',
      coordinator_pane_key: AGY_PANE_KEY
    })

    // The sender still uses the pane address; routing resolves the bound Run itself.
    const sent = (await h.call(
      'orchestration.send',
      { from: 'term_a', to: 'term_agy', subject: 'ping', body: 'first' },
      ctx
    )) as { message: { id: string; run_id: string }; delivery?: string; warnings?: unknown[] }

    expect(sent.message.run_id).toBe(runId)
    expect(sent.delivery).not.toBe('enqueue_only')
    expect(sent.warnings ?? []).toEqual([])

    const checked = (await h.call('orchestration.check', { terminal: 'term_agy' }, ctx)) as {
      deliveryId: string | null
      messages: { id: string }[]
      replayed: boolean
    }
    expect(checked.messages.map((row) => row.id)).toEqual([sent.message.id])
    expect(checked.deliveryId).not.toBeNull()

    // Mail arriving while that Delivery sits unacked must not be swallowed by it: the replayed
    // check reports newerUnreadCount so the consumer acks and checks again (#237 Phase 0).
    await h.call(
      'orchestration.send',
      { from: 'term_a', to: 'term_agy', subject: 'ping', body: 'second' },
      ctx
    )
    const replayed = (await h.call('orchestration.check', { terminal: 'term_agy' }, ctx)) as {
      replayed: boolean
      newerUnreadCount?: number
      messages: { body: string }[]
    }
    expect(replayed.replayed).toBe(true)
    expect(replayed.newerUnreadCount).toBe(1)
    // The outstanding Delivery still only carries the first message.
    expect(replayed.messages.map((row) => row.body)).toEqual(['first'])

    // Ack the batch, check again: the second message arrives in a fresh Delivery.
    const acked = (await h.call(
      'orchestration.check',
      { terminal: 'term_agy', ack: checked.deliveryId },
      ctx
    )) as { deliveryId: string | null; messages: { body: string }[] }
    void acked
    const next = (await h.call('orchestration.check', { terminal: 'term_agy' }, ctx)) as {
      messages: { body: string }[]
    }
    expect(next.messages.map((row) => row.body)).toEqual(['second'])
  })

  it('still leaves a non-orchestrated pane on the pull-only run_unbound path', async () => {
    const { ctx } = setupPane()

    const sent = (await h.call(
      'orchestration.send',
      { from: 'term_a', to: 'term_agy', subject: 'ping' },
      ctx
    )) as { message: { run_id: string }; delivery?: string }

    expect(sent.message.run_id).toBe('run_unbound')
    expect(sent.delivery).toBe('enqueue_only')
  })

  it('still delivers to a re-minted pane Run after its live pane key drifts (#585)', async () => {
    const { db, runtime, ctx } = setupPane()
    let livePaneKey = AGY_PANE_KEY
    vi.mocked(runtime.getTerminalPaneKey).mockImplementation((handle) =>
      handle === 'term_agy' ? livePaneKey : handle === 'term_a' ? 'tab_a:leaf_a' : null
    )

    const terminal = await runtime.createPaneOrchestrationRun(agentPaneTerminal())
    const runId = terminal.orchestrationRunId as string
    const sent = (await h.call(
      'orchestration.send',
      { from: 'term_a', to: 'term_agy', subject: 'ping', body: 'plan gate' },
      ctx
    )) as { message: { id: string } }

    // The renderer materializes the background pane under a new tab/leaf, same terminal handle.
    livePaneKey = REMINTED_PANE_KEY

    const checked = (await h.call('orchestration.check', { terminal: 'term_agy' }, ctx)) as {
      messages: { id: string }[]
    }
    expect(checked.messages.map((row) => row.id)).toEqual([sent.message.id])
    // The binding followed the live key, so the next direct lookup resolves without repair.
    expect(db.getRunRaw(runId)?.coordinator_pane_key).toBe(REMINTED_PANE_KEY)
    expect(db.getCurrentRunForPane(REMINTED_PANE_KEY)?.id).toBe(runId)
  })

  it('refuses sends to a retired auto run and drops it from the pane-address fallback', async () => {
    const { db, runtime, ctx } = setupPane()
    const terminal = await runtime.createPaneOrchestrationRun(agentPaneTerminal())
    const runId = terminal.orchestrationRunId as string

    // The pane was explicitly destroyed before the Run earned work: it retires (#237 Phase 2).
    db.retireUnpromotedAutoPaneRun(runId)

    await expect(
      h.call('orchestration.send', { from: 'term_a', to: `run:${runId}`, subject: 'ping' }, ctx)
    ).rejects.toMatchObject({ code: 'run_retired' })

    // Mail to the dead pane's handle must not resurrect the retired Run mailbox either.
    const sent = (await h.call(
      'orchestration.send',
      { from: 'term_a', to: 'term_agy', subject: 'ping' },
      ctx
    )) as { message: { run_id: string }; delivery?: string }
    expect(sent.message.run_id).toBe('run_unbound')
  })
})
