import { describe, expect, it, vi } from 'vitest'
import { OrcaRuntimeService } from './orca-runtime'
import { getDefaultWorkspaceSession } from '../../shared/constants'
import { makePaneKey } from '../../shared/stable-pane-id'

// Issue #312: before the first completed local controller inventory, an empty
// PTY registry cannot prove a daemon-kept PTY died, so the pane→PTY lookup must
// answer "cannot tell" (undefined) rather than "none" (null).

const LEAF_ID = '11111111-1111-4111-8111-111111111111'
const WORKTREE_ID = 'repo-local::/tmp/local-worktree'

function makeStore() {
  return {
    getWorkspaceSession: vi.fn(() => getDefaultWorkspaceSession()),
    getWorkspaceSessionHostIds: vi.fn(() => ['local']),
    getFolderWorkspaces: vi.fn(() => []),
    getProjectGroups: vi.fn(() => []),
    setWorkspaceSession: vi.fn(),
    getRepos: vi.fn(() => [
      {
        id: 'repo-local',
        path: '/tmp/local-worktree',
        displayName: 'local',
        badgeColor: '#000000',
        addedAt: 0
      }
    ]),
    getRepo: vi.fn(),
    getAllWorktreeMeta: vi.fn(() => ({})),
    getWorktreeMeta: vi.fn(() => undefined),
    setWorktreeMeta: vi.fn(),
    removeWorktreeMeta: vi.fn(),
    getSettings: vi.fn(() => ({ workspaceDir: '/tmp/workspaces' })),
    getProjects: vi.fn(() => [])
  }
}

function makeRuntime(withController: boolean): OrcaRuntimeService {
  const runtime = new OrcaRuntimeService(makeStore() as never)
  if (withController) {
    runtime.setPtyController({
      spawn: vi.fn(async () => ({ id: 'never' })),
      write: () => true,
      kill: () => true,
      listProcesses: vi.fn(async () => []),
      listProcessesWithHostScope: vi.fn(async () => ({ processes: [], hostIds: ['local'] }))
    } as never)
  }
  return runtime
}

describe('getLivePtyIdForPaneKey', () => {
  it('answers undefined until the first local inventory completes, then null', async () => {
    const runtime = makeRuntime(true)
    const paneKey = makePaneKey('tab-1', LEAF_ID)

    expect(runtime.getLivePtyIdForPaneKey(paneKey)).toBeUndefined()

    // A worktree-scoped refresh cannot vouch for panes outside that worktree.
    await runtime.listTerminals(`id:${WORKTREE_ID}`)
    expect(runtime.getLivePtyIdForPaneKey(paneKey)).toBeUndefined()

    await runtime.listTerminals()

    expect(runtime.getLivePtyIdForPaneKey(paneKey)).toBeNull()
  })

  it('accepts a full-scope local-only inventory with connectionId null as answered', async () => {
    const runtime = makeRuntime(true)
    const paneKey = makePaneKey('tab-1', LEAF_ID)
    const internals = runtime as unknown as {
      refreshPtyWorktreeRecordsWithControllerInventory: (
        worktrees: unknown[],
        targetWorktreeId: string | null,
        deadline: number | undefined,
        connectionId: string | null
      ) => Promise<unknown>
    }

    expect(runtime.getLivePtyIdForPaneKey(paneKey)).toBeUndefined()

    await internals.refreshPtyWorktreeRecordsWithControllerInventory([], null, undefined, null)

    expect(runtime.getLivePtyIdForPaneKey(paneKey)).toBeNull()
  })

  it('returns null without a pty controller — there is no inventory to wait for', () => {
    const runtime = makeRuntime(false)

    expect(runtime.getLivePtyIdForPaneKey(makePaneKey('tab-1', LEAF_ID))).toBeNull()
  })

  it('returns the connected PTY id even before the first inventory', async () => {
    const runtime = makeRuntime(true)
    runtime.attachWindow(1)
    runtime.syncWindowGraph(1, {
      tabs: [
        {
          tabId: 'tab-1',
          worktreeId: WORKTREE_ID,
          title: '',
          activeLeafId: LEAF_ID,
          layout: null
        }
      ],
      leaves: [
        {
          tabId: 'tab-1',
          worktreeId: WORKTREE_ID,
          leafId: LEAF_ID,
          paneRuntimeId: 1,
          ptyId: 'pty-live-1',
          paneTitle: null,
          title: ''
        }
      ]
    })

    expect(runtime.getLivePtyIdForPaneKey(makePaneKey('tab-1', LEAF_ID))).toBe('pty-live-1')
  })
})
