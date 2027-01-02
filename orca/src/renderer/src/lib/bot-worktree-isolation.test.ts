import { describe, expect, it } from 'vitest'
import { BOT_WORKTREE_ID } from '../../../shared/constants'
import { WORKTREE_ID_SEPARATOR } from '../../../shared/worktree/id'
import type { AppState } from '@/store/types'
import type { Repo } from '../../../shared/repo-types'
import type { Worktree } from '../../../shared/worktree/types'
import type { WorktreeLineage } from '../../../shared/worktree/lineage-types'
import { LOCAL_EXECUTION_HOST_ID } from '../../../shared/execution-host'
import {
  resolveTerminalStartupCwdForWorkspace,
  requestsCwdOutsideWorkspaceRootForWorkspace
} from '../../../shared/terminal-startup-cwd'
import { workspaceKindForWorktreeId } from '../../../shared/workspace-launch-kind'
import { resolveAgentLaunchRoute } from './agent-launch-routing'
import { getConnectionIdFromState } from './connection-owner-resolution'
import {
  getLocalAgentPreflightContext,
  getLocalProjectExecutionRuntimeContext
} from './local-preflight-context'
import { getResolvedExecutionHostIdForWorktree } from './resolved-worktree-execution-host'
import { resolveTerminalHostOwnership, resolveTerminalWorktreeRoute } from './terminal-worktree-route'
import { resolveActivationPtyListScope } from './worktree-activation-pty-inventory'
import {
  getExecutionHostIdForWorktree,
  getExplicitRuntimeEnvironmentIdForWorktree,
  getKnownExecutionHostIdForWorktree,
  getRuntimeEnvironmentIdForWorktree,
  getSettingsForWorktreeRuntimeOwner
} from './worktree-runtime-owner'
import { resolveWorkspaceTerminalHostAuthority } from './workspace-terminal-host-authority'
import { projectWorkspaceSurfaces } from '../components/workspace-surface-projection'
import { getIndexedWorktreeMap } from '../store/worktree-repo-index'
import { computeVisibleWorktreeIds } from '../components/sidebar/visible-worktrees'

function focusedRuntimeState(): AppState {
  return {
    settings: {
      activeRuntimeEnvironmentId: 'remote-env',
      localWindowsRuntimeDefault: { kind: 'wsl', distro: 'Ubuntu' },
      localAgentRuntime: 'wsl',
      localAgentWslDistro: 'Ubuntu'
    },
    repos: [{ id: 'repo-1', connectionId: null, executionHostId: 'runtime:remote-env' }],
    worktreesByRepo: {
      'repo-1': [{ id: `repo-1${WORKTREE_ID_SEPARATOR}/w`, repoId: 'repo-1', path: '/w' }]
    },
    folderWorkspaces: [],
    projectGroups: [],
    runtimeEnvironments: [{ id: 'remote-env' }],
    runtimeEnvironmentCatalogHydrated: true,
    removedRuntimeEnvironmentIds: new Set<string>()
  } as unknown as AppState
}

function worktree(id: string, repoId = 'repo-1'): Worktree {
  return {
    id,
    repoId,
    path: `/tmp/${id}`,
    head: 'abc',
    branch: 'refs/heads/main',
    isBare: false,
    isMainWorktree: false,
    displayName: id,
    comment: '',
    linkedIssue: null,
    linkedPR: null,
    linkedLinearIssue: null,
    isArchived: false,
    isUnread: false,
    isPinned: false,
    sortOrder: 0,
    lastActivityAt: 0
  } as Worktree
}

describe('BOT_WORKTREE_ID isolation', () => {
  it('binds terminal and runtime ownership to the local host', () => {
    const state = focusedRuntimeState()
    expect(getRuntimeEnvironmentIdForWorktree(state, BOT_WORKTREE_ID)).toBeNull()
    expect(getExplicitRuntimeEnvironmentIdForWorktree(state, BOT_WORKTREE_ID)).toBeNull()
    expect(getExecutionHostIdForWorktree(state, BOT_WORKTREE_ID)).toBe('local')
    expect(getKnownExecutionHostIdForWorktree(state, BOT_WORKTREE_ID)).toBe('local')
    expect(getResolvedExecutionHostIdForWorktree(state, BOT_WORKTREE_ID)).toBe('local')
    expect(getSettingsForWorktreeRuntimeOwner(state, BOT_WORKTREE_ID)).toMatchObject({
      activeRuntimeEnvironmentId: null
    })
    expect(getConnectionIdFromState(state, BOT_WORKTREE_ID)).toBeNull()
    expect(resolveTerminalWorktreeRoute(state, BOT_WORKTREE_ID)).toEqual({
      runtimeEnvironmentId: null
    })
    expect(resolveTerminalHostOwnership(state, BOT_WORKTREE_ID, 'teardown')).toEqual({
      kind: 'local-or-ssh',
      runtimeEnvironmentId: null
    })
    expect(resolveWorkspaceTerminalHostAuthority(state, BOT_WORKTREE_ID)).toBe('none')
    expect(resolveActivationPtyListScope(state, BOT_WORKTREE_ID)).toEqual({ connectionId: null })
    expect(getLocalProjectExecutionRuntimeContext(state, BOT_WORKTREE_ID, 'win32')).toBeUndefined()
    expect(getLocalAgentPreflightContext(state, 'win32', {}, BOT_WORKTREE_ID)).toBeUndefined()
  })

  it('binds BOT ownership to the paired environment on a web client', () => {
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the test installs the two globals the web-client gate reads and restores them after.
    const globalScope = globalThis as { __ORCA_WEB_CLIENT__?: boolean; window?: unknown }
    const previousWebClient = globalScope.__ORCA_WEB_CLIENT__
    const previousWindow = globalScope.window
    globalScope.__ORCA_WEB_CLIENT__ = true
    globalScope.window = {
      localStorage: {
        getItem: () =>
          JSON.stringify({
            id: 'paired-env',
            name: 'Host',
            endpoints: [{ id: 'e1', kind: 'websocket', label: '', endpoint: 'wss://h', deviceToken: 'd', publicKeyB64: 'k' }]
          })
      }
    }
    try {
      const state = focusedRuntimeState()
      expect(getRuntimeEnvironmentIdForWorktree(state, BOT_WORKTREE_ID)).toBe('paired-env')
      expect(getExplicitRuntimeEnvironmentIdForWorktree(state, BOT_WORKTREE_ID)).toBe('paired-env')
      expect(getKnownExecutionHostIdForWorktree(state, BOT_WORKTREE_ID)).toBe(
        `runtime:${encodeURIComponent('paired-env')}`
      )
      expect(getExecutionHostIdForWorktree(state, BOT_WORKTREE_ID)).toBe(
        `runtime:${encodeURIComponent('paired-env')}`
      )
      expect(getSettingsForWorktreeRuntimeOwner(state, BOT_WORKTREE_ID)).toMatchObject({
        activeRuntimeEnvironmentId: 'paired-env'
      })
    } finally {
      globalScope.__ORCA_WEB_CLIENT__ = previousWebClient
      if (previousWindow === undefined) {
        delete globalScope.window
      } else {
        globalScope.window = previousWindow
      }
    }
  })

  it('uses its own launch kind and local startup directory, never WSL/SSH or structured chat', () => {
    expect(workspaceKindForWorktreeId(BOT_WORKTREE_ID)).toBe('bot')
    expect(
      resolveTerminalStartupCwdForWorkspace({
        workspaceId: BOT_WORKTREE_ID,
        requestedCwd: '/home/me/.orca/bot'
      })
    ).toBe('/home/me/.orca/bot')
    expect(
      requestsCwdOutsideWorkspaceRootForWorkspace({
        workspaceId: BOT_WORKTREE_ID,
        requestedCwd: '/custom/bot'
      })
    ).toBe(true)
    expect(
      resolveAgentLaunchRoute({
        agent: 'codex',
        settings: {
          experimentalNativeChat: true,
          experimentalStructuredNativeChat: true,
          openAgentTabsInChatByDefault: true
        },
        executionHostId: 'local',
        hostCapabilities: [],
        workspaceKind: 'bot'
      })
    ).toBe('terminal-tui')
  })

  it('never appears in WorktreeList inputs or terminal workbench workspace surfaces', () => {
    const repo: Repo = {
      id: 'repo-1',
      path: '/repo-1',
      displayName: 'repo-1',
      badgeColor: 'gray',
      addedAt: 0
    }
    const worktreesByRepo = {
      'repo-1': [worktree(BOT_WORKTREE_ID), worktree(`repo-1${WORKTREE_ID_SEPARATOR}/w`)]
    }
    const visibleIds = computeVisibleWorktreeIds(worktreesByRepo, [], {
      filterRepoIds: [],
      showSleepingWorkspaces: true,
      tabsByWorktree: {},
      ptyIdsByTabId: {},
      browserTabsByWorktree: {},
      worktreeIdsWithLiveAgent: new Set(),
      hideDefaultBranchWorkspace: false,
      hideAutomationGeneratedWorkspaces: false,
      hideCliCreatedWorkspaces: false,
      hideDetachedHeadWorkspaces: false,
      hideWorkspacesFromOtherDevices: false,
      pairedDeviceIdsByEnvironment: new Map(),
      repoMap: new Map([['repo-1', repo]]),
      workspaceHostScope: 'all',
      defaultHostId: LOCAL_EXECUTION_HOST_ID,
      worktreeLineageById: {} as Record<string, WorktreeLineage>
    })
    expect(visibleIds).not.toContain(BOT_WORKTREE_ID)

    const surfaces = projectWorkspaceSurfaces({
      worktreesById: getIndexedWorktreeMap(worktreesByRepo),
      folderWorkspaces: [],
      activeWorkspaceId: null,
      activeWorkspaceResolvedHostId: null
    })
    expect(surfaces.map((surface) => surface.id)).not.toContain(BOT_WORKTREE_ID)
  })
})
