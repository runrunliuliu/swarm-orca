import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ status: vi.fn(), install: vi.fn() }))

vi.mock('./managed-agent-hook-controls', () => ({
  getManagedAgentHookStatus: mocks.status,
  installManagedAgentHooks: mocks.install
}))

import {
  ensureSpawnManagedAgentHooks,
  resolveSpawnManagedHookTarget,
  type SpawnManagedHookRequest
} from './spawn-managed-hook-install'

function request(
  overrides: Partial<SpawnManagedHookRequest & { installEnabled: boolean }> = {}
): SpawnManagedHookRequest & { installEnabled: boolean } {
  return {
    launchAgent: 'codebuddy',
    connectionId: undefined,
    wslDistro: null,
    isAdoptedPane: false,
    settings: null,
    installEnabled: true,
    ...overrides
  }
}

function status(agent: 'codebuddy' | 'claude', state: 'installed' | 'not_installed' | 'partial') {
  return {
    agent,
    state,
    configPath: `/home/u/.${agent}/settings.json`,
    managedHooksPresent: state !== 'not_installed',
    detail: null
  }
}

const GATED: readonly [string, Partial<SpawnManagedHookRequest & { installEnabled: boolean }>][] = [
  ['an agent with no managed hook installer', { launchAgent: 'aider' }],
  ['a pane with no declared agent', { launchAgent: undefined }],
  ['a non-string agent from the spawn payload', { launchAgent: 42 }],
  ['an SSH pane', { connectionId: 'ssh-1' }],
  ['a WSL pane', { wslDistro: 'Ubuntu-24.04' }],
  ['a pane adopted from a live owner', { isAdoptedPane: true }],
  ['a build whose startup reconcile is gated off', { installEnabled: false }],
  ['the global hooks switch turned off', { settings: { agentStatusHooksEnabled: false } }],
  ['this agent opted out in settings', { settings: { disabledTuiAgents: ['codebuddy'] } }]
]

describe('a launch resolves the agent whose hooks it must have', () => {
  it('names the declared agent when it is a managed hook target', () => {
    expect(resolveSpawnManagedHookTarget(request())).toBe('codebuddy')
    expect(resolveSpawnManagedHookTarget(request({ launchAgent: 'trae' }))).toBe('trae')
  })

  it.each(GATED)('resolves nothing for %s', (_label, overrides) => {
    expect(resolveSpawnManagedHookTarget(request(overrides))).toBeNull()
  })
})

describe('launch-prep managed hooks', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.install.mockResolvedValue([status('codebuddy', 'installed')])
  })

  it('writes nothing when the agent is already installed', async () => {
    mocks.status.mockReturnValue(status('codebuddy', 'installed'))

    await expect(ensureSpawnManagedAgentHooks(null, 'codebuddy')).resolves.toEqual(
      status('codebuddy', 'installed')
    )
    expect(mocks.install).not.toHaveBeenCalled()
  })

  it.each(['not_installed', 'partial'] as const)(
    'installs that one agent once when its hooks are %s',
    async (state) => {
      mocks.status.mockReturnValue(status('codebuddy', state))

      await expect(
        ensureSpawnManagedAgentHooks(null, 'codebuddy', { shouldHydrateShellPath: true })
      ).resolves.toEqual(status('codebuddy', 'installed'))
      expect(mocks.install).toHaveBeenCalledExactlyOnceWith(null, {
        agents: ['codebuddy'],
        shouldHydrateShellPath: true
      })
    }
  )

  it('leaves shell PATH hydration to the caller', async () => {
    mocks.status.mockReturnValue(null)

    await ensureSpawnManagedAgentHooks({ agentCmdOverrides: {} }, 'claude')

    expect(mocks.install).toHaveBeenCalledExactlyOnceWith(
      { agentCmdOverrides: {} },
      {
        agents: ['claude']
      }
    )
  })
})
