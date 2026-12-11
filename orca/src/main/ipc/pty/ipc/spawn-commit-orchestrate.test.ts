import { afterEach, describe, expect, it, vi } from 'vitest'
import { ptySizes } from '../delivery/visibility-state'
import { ptyIncarnationById, ptyOwnership } from '../provider/ownership-state'
import { commitPtyIpcSpawn } from './spawn-commit'
import { createPtyIpcSpawnState } from './spawn-state'
import type { PtySpawnIpcArgs, PtySpawnIpcDeps } from './spawn-types'

const PTY_ID = 'orca-ipc-pty-orchestrate'
const INCARNATION_ID = 'inc-ipc-orchestrate'
const PANE_KEY = 'tab-1:leaf-1'

async function commit(
  args: Partial<PtySpawnIpcArgs>,
  options?: {
    isReattach?: boolean
    ensure?: ReturnType<typeof vi.fn>
    stablePaneOwner?: boolean
  }
) {
  const ensurePaneOrchestrationRun = options?.ensure ?? vi.fn().mockResolvedValue('run_auto')
  const runtime = {
    registerPreAllocatedHandleForPty: vi.fn(),
    registerPty: vi.fn(),
    cancelPendingPtyRegistration: vi.fn(),
    reflowHeadlessTerminalToPtyGrid: vi.fn(),
    noteTerminalSpawnCommand: vi.fn(),
    ensurePaneOrchestrationRun
  }
  const ports = {
    runtime,
    store: { persistPtyBinding: vi.fn().mockResolvedValue(true) },
    options: {},
    sendPtySpawnedToRenderer: vi.fn()
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the commit reads only the ports above, and the store only for its binding save.
  const deps = ports as unknown as PtySpawnIpcDeps
  const ctx = createPtyIpcSpawnState(deps, {
    worktreeId: 'wt-1',
    tabId: 'tab-1',
    leafId: 'leaf-1',
    cols: 120,
    rows: 40,
    ...args
  })
  ctx.validatedLeafId = 'leaf-1'
  ctx.validatedPaneKey = PANE_KEY
  ctx.provider = { ...ctx.provider, shutdown: vi.fn().mockResolvedValue(undefined) }
  ctx.result = {
    id: PTY_ID,
    incarnationId: INCARNATION_ID,
    ...(options?.isReattach ? { isReattach: true } : {})
  }
  if (options?.stablePaneOwner) {
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the gate only checks non-null.
    ctx.stablePaneOwner = {} as never
  }
  const outcome = await commitPtyIpcSpawn(ctx).then(
    () => 'committed',
    () => 'discarded'
  )
  return { outcome, ensurePaneOrchestrationRun }
}

describe('renderer spawn commit: pane orchestration run (#237)', () => {
  afterEach(() => {
    ptySizes.delete(PTY_ID)
    ptyOwnership.delete(PTY_ID)
    ptyIncarnationById.delete(PTY_ID)
  })

  it('ensures an auto_pane Run for a fresh orchestrated agent spawn', async () => {
    const { outcome, ensurePaneOrchestrationRun } = await commit({
      orchestrate: true,
      launchAgent: 'codex'
    })

    expect(outcome).toBe('committed')
    expect(ensurePaneOrchestrationRun).toHaveBeenCalledWith({
      paneKey: PANE_KEY,
      title: 'codex'
    })
  })

  it('skips reattach spawns', async () => {
    const { ensurePaneOrchestrationRun } = await commit(
      { orchestrate: true, launchAgent: 'codex' },
      { isReattach: true }
    )

    expect(ensurePaneOrchestrationRun).not.toHaveBeenCalled()
  })

  it('skips spawns without an agent launch', async () => {
    const { ensurePaneOrchestrationRun } = await commit({ orchestrate: true })

    expect(ensurePaneOrchestrationRun).not.toHaveBeenCalled()
  })

  it('skips spawns without the orchestrate flag', async () => {
    const { ensurePaneOrchestrationRun } = await commit({ launchAgent: 'codex' })

    expect(ensurePaneOrchestrationRun).not.toHaveBeenCalled()
  })

  it('skips spawns adopted under a stable pane owner', async () => {
    const { ensurePaneOrchestrationRun } = await commit(
      { orchestrate: true, launchAgent: 'codex' },
      { stablePaneOwner: true }
    )

    expect(ensurePaneOrchestrationRun).not.toHaveBeenCalled()
  })

  it('skips SSH spawns whose in-pane CLI may not reach this runtime', async () => {
    const { ensurePaneOrchestrationRun } = await commit({
      orchestrate: true,
      launchAgent: 'codex',
      connectionId: 'ssh-1'
    })

    expect(ensurePaneOrchestrationRun).not.toHaveBeenCalled()
  })

  it('still commits when run creation rejects', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const { outcome } = await commit(
        { orchestrate: true, launchAgent: 'codex' },
        { ensure: vi.fn().mockRejectedValue(new Error('db gone')) }
      )

      expect(outcome).toBe('committed')
    } finally {
      warn.mockRestore()
    }
  })
})
