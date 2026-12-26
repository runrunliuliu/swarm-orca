import { describe, expect, it } from 'vitest'
import { OrcaRuntimeService } from './orca-runtime'
import type { RuntimePtyPaneKeyAuthorityEvent } from './runtime-terminal-contracts'

// #587: a `presentation:'background'` PTY keeps posting agent hooks under the
// immutable `ORCA_PANE_KEY` it spawned with, while a later renderer remount can
// re-key `pty.paneKey` to a fresh `tabId:leafId`. The runtime must remember the
// spawn key, keep resolving it to the PTY, and report verified drift once so the
// hook server can alias the spawn key onto the live pane authority.

const PTY_ID = 'pty-spawn-drift'
const WORKTREE_ID = 'repo::/worktree'
const TAB_A = 'tab-a'
const LEAF_A = '11111111-1111-4111-8111-111111111111'
const TAB_B = 'tab-b'
const LEAF_B = '22222222-2222-4222-8222-222222222222'
const SPAWN_PANE_KEY = `${TAB_A}:${LEAF_A}`
const LIVE_PANE_KEY = `${TAB_B}:${LEAF_B}`

function makeRuntime() {
  const drift: RuntimePtyPaneKeyAuthorityEvent[] = []
  const runtime = new OrcaRuntimeService(null, undefined, {
    onPtyPaneKeyAuthorityDrift: (event) => drift.push(event)
  })
  runtime.setPtyController({
    write: () => true,
    kill: () => true,
    getForegroundProcess: async () => null
  })
  return { runtime, drift }
}

function spawn(runtime: OrcaRuntimeService, incarnationId = 'inc-1'): void {
  runtime.registerPty(PTY_ID, WORKTREE_ID, null, {
    tabId: TAB_A,
    leafId: LEAF_A,
    incarnationId
  })
}

function syncGraph(runtime: OrcaRuntimeService, tabId: string, leafId: string): void {
  runtime.attachWindow(1)
  runtime.syncWindowGraph(1, {
    tabs: [{ tabId, worktreeId: WORKTREE_ID, title: '', activeLeafId: leafId, layout: null }],
    leaves: [
      {
        tabId,
        worktreeId: WORKTREE_ID,
        leafId,
        paneRuntimeId: 1,
        ptyId: PTY_ID
      }
    ]
  })
}

describe('PTY spawn pane-key authority (#587)', () => {
  it('binds the spawn pane key at registration and reports verified drift once per live key', () => {
    const { runtime, drift } = makeRuntime()
    spawn(runtime)
    syncGraph(runtime, TAB_B, LEAF_B)

    expect(drift).toEqual([
      {
        ptyId: PTY_ID,
        kind: 'alias',
        spawnPaneKey: SPAWN_PANE_KEY,
        livePaneKey: LIVE_PANE_KEY,
        worktreeId: WORKTREE_ID,
        incarnationId: 'inc-1'
      }
    ])

    // A repeated graph statement for the same live key must not re-report.
    syncGraph(runtime, TAB_B, LEAF_B)
    expect(drift).toHaveLength(1)
  })

  it('keeps resolving the immutable spawn pane key to the remounted PTY', () => {
    const { runtime } = makeRuntime()
    spawn(runtime)
    syncGraph(runtime, TAB_B, LEAF_B)

    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: getPtyRecordForPaneKey is protected; the spawn-key fallback is the unit under test.
    const lookup = runtime as unknown as {
      getPtyRecordForPaneKey: (paneKey: string) => { ptyId: string } | null
    }
    expect(lookup.getPtyRecordForPaneKey(SPAWN_PANE_KEY)?.ptyId).toBe(PTY_ID)
    expect(lookup.getPtyRecordForPaneKey(LIVE_PANE_KEY)?.ptyId).toBe(PTY_ID)
  })

  it('resets the spawn identity on incarnation rotation, then aliases the new spawn key', () => {
    const { runtime, drift } = makeRuntime()
    spawn(runtime, 'inc-1')
    syncGraph(runtime, TAB_B, LEAF_B)
    expect(drift).toHaveLength(1)

    // The replacement incarnation re-registers under the same surface; the old
    // spawn identity is retired before the record is rebound.
    spawn(runtime, 'inc-2')
    expect(drift[1]).toMatchObject({
      ptyId: PTY_ID,
      kind: 'reset',
      spawnPaneKey: SPAWN_PANE_KEY,
      incarnationId: 'inc-2'
    })

    // The new incarnation's own spawn key drifts to the live surface exactly once.
    syncGraph(runtime, TAB_B, LEAF_B)
    expect(drift[2]).toMatchObject({
      kind: 'alias',
      spawnPaneKey: SPAWN_PANE_KEY,
      livePaneKey: LIVE_PANE_KEY,
      incarnationId: 'inc-2'
    })
    expect(drift).toHaveLength(3)
  })

  it('does not report drift while the record is disconnected', () => {
    const { runtime, drift } = makeRuntime()
    spawn(runtime)
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: recordPtyWorktree is protected; driving it directly is the only way to combine a pane-key write with a disconnected record.
    const write = runtime as unknown as {
      recordPtyWorktree: (ptyId: string, worktreeId: string, state: Record<string, unknown>) => void
    }
    write.recordPtyWorktree(PTY_ID, WORKTREE_ID, {
      connected: false,
      tabId: TAB_B,
      paneKey: LIVE_PANE_KEY
    })

    expect(drift).toHaveLength(0)
  })
})
