import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { OrcaRuntimeService } from './orca-runtime-test-mocks.spec'
import './orca-runtime-test-lifecycle.spec'
import { store, TEST_WORKTREE_ID, TEST_WORKTREE_PATH } from './orca-runtime-test-fixtures.spec'
import { OrchestrationDb } from './orchestration/db'
import { makePaneKey } from '../../shared/stable-pane-id'

const TAB_ID = '9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d'
const LEAF_ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301'
const PANE_KEY = makePaneKey(TAB_ID, LEAF_ID)
const LIVE_OWNER = { handle: 'term_live', tabId: TAB_ID, leafId: LEAF_ID }
const CONTROLLER_OPTIONS = {
  command: 'controller-program',
  controllerLaunch: { schemaVersion: 1 as const },
  tabId: TAB_ID,
  leafId: LEAF_ID
}

let db: OrchestrationDb
afterEach(() => db?.close())

function fixture(adoption?: 'before-spawn' | 'spawn-race') {
  db = new OrchestrationDb(':memory:')
  const runtime = new OrcaRuntimeService(store)
  runtime.setOrchestrationDb(db)
  const spawn = vi.fn().mockResolvedValue({
    id: 'pty-controller',
    incarnationId: 'incarnation-new',
    ...(adoption === 'spawn-race' ? { stablePaneOwner: LIVE_OWNER } : {})
  })
  const kill = vi.fn(() => true)
  const release = vi.fn()
  const reveal = vi.fn().mockResolvedValue({ tabId: TAB_ID })
  runtime.setPtyController({
    claimStablePaneCreate: () => release,
    adoptStablePane: vi.fn().mockResolvedValue(adoption === 'before-spawn' ? LIVE_OWNER : null),
    spawn,
    kill,
    write: () => true,
    getForegroundProcess: async () => null
  })
  runtime.setNotifier({
    worktreesChanged: vi.fn(),
    reposChanged: vi.fn(),
    activateWorktree: vi.fn(),
    createTerminal: vi.fn(),
    revealTerminalSession: reveal,
    splitTerminal: vi.fn(),
    renameTerminal: vi.fn(),
    focusTerminal: vi.fn(),
    closeTerminal: vi.fn(),
    sleepWorktree: vi.fn(),
    terminalFitOverrideChanged: vi.fn(),
    terminalDriverChanged: vi.fn()
  })
  runtime.attachWindow(1)
  runtime.syncWindowGraph(1, { tabs: [], leaves: [] })
  return { runtime, spawn, kill, release, reveal }
}

describe('controller terminal creation', () => {
  it.each(['before-spawn', 'spawn-race'] as const)(
    'refuses %s adoption without replacing the live authorization',
    async (adoption) => {
      const { runtime, spawn, kill, release, reveal } = fixture(adoption)
      const original = {
        paneKey: PANE_KEY,
        worktreeId: TEST_WORKTREE_ID,
        incarnationId: 'incarnation-live',
        launchTokenHash: 'a'.repeat(64),
        hostScope: { kind: 'local' as const, hostId: 'local' }
      }
      db.recordControllerLaunchRegistration(original)
      await expect(
        runtime.createTerminal(`path:${TEST_WORKTREE_PATH}`, {
          ...CONTROLLER_OPTIONS,
          requireFreshPane: false
        })
      ).rejects.toThrow('agent_launch_pane_already_live')
      expect(spawn).toHaveBeenCalledTimes(adoption === 'before-spawn' ? 0 : 1)
      expect(db.readControllerLaunchRegistration(PANE_KEY)).toEqual(original)
      expect((await runtime.listTerminals()).terminals).toEqual([])
      expect(kill).not.toHaveBeenCalled()
      expect(reveal).not.toHaveBeenCalled()
      expect(release).toHaveBeenCalledTimes(1)
    }
  )

  it('keeps its secret in the PTY environment, not the reveal payload or create response', async () => {
    const { runtime, spawn, reveal } = fixture()
    const created = await runtime.createTerminal(`path:${TEST_WORKTREE_PATH}`, CONTROLLER_OPTIONS)
    const secret = spawn.mock.calls[0][0].env.ORCA_AGENT_LAUNCH_TOKEN
    expect(typeof secret).toBe('string')
    expect(secret.length).toBeGreaterThan(0)
    expect(db.readControllerLaunchRegistration(PANE_KEY)?.launchTokenHash).toBe(
      createHash('sha256').update(secret).digest('hex')
    )
    expect(reveal).toHaveBeenCalledTimes(1)
    expect(reveal.mock.calls[0][1]).not.toHaveProperty('launchToken')
    expect(JSON.stringify(reveal.mock.calls)).not.toContain(secret)
    expect(JSON.stringify(created)).not.toContain(secret)
    expect(runtime.getOrchestrationLaunchRole(created.handle)).toBe('controller')
  })

  it('still permits ordinary terminal adoption', async () => {
    const { runtime, reveal } = fixture('spawn-race')
    const created = await runtime.createTerminal(`path:${TEST_WORKTREE_PATH}`, {
      command: 'ordinary-program',
      tabId: TAB_ID,
      leafId: LEAF_ID
    })
    expect(created.isReattach).toBe(true)
    expect(db.readControllerLaunchRegistration(PANE_KEY)).toBeNull()
    expect(reveal).toHaveBeenCalledTimes(1)
  })
})
