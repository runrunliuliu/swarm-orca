import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RuntimeClient } from '../runtime-client'
import { TERMINAL_HANDLERS } from './terminal'
import { CONTROLLER_LAUNCH_RUNTIME_CAPABILITY } from '../../shared/controller-launch'

const WORKTREE = 'path:/opt/peer'

function controllerClient(
  call: ReturnType<typeof vi.fn>,
  options: { supported?: boolean; reachable?: boolean } = {}
): RuntimeClient {
  const client = {
    call,
    isRemote: false,
    getCliStatus: vi.fn().mockResolvedValue({
      result: {
        runtime:
          options.reachable === false
            ? { reachable: false, runtimeId: null }
            : {
                reachable: true,
                runtimeId: 'runtime-current',
                capabilities:
                  options.supported === false ? [] : [CONTROLLER_LAUNCH_RUNTIME_CAPABILITY]
              }
      }
    })
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: `terminal create` reads only `call`, `isRemote`, and `getCliStatus`, all stubbed above.
  return client as unknown as RuntimeClient
}

function flags(entries: [string, string | boolean][]): Map<string, string | boolean> {
  return new Map(entries)
}

function controllerFlags(command: string | undefined): Map<string, string | boolean> {
  const entries: [string, string | boolean][] = [
    ['worktree', WORKTREE],
    ['controller', true]
  ]
  if (command !== undefined) {
    entries.splice(1, 0, ['command', command])
  }
  return flags(entries)
}

function create(flagMap: Map<string, string | boolean>, client: RuntimeClient) {
  return TERMINAL_HANDLERS['terminal create']({
    flags: flagMap,
    client,
    cwd: '/opt/peer',
    json: true
  })
}

describe('terminal create --controller', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('asks the host for a controller launch instead of a renderer-backed agent tab', async () => {
    const call = vi.fn().mockResolvedValue({
      result: { terminal: { handle: 'term_controller', worktreeId: 'repo::/opt/peer' } }
    })
    vi.spyOn(console, 'log').mockImplementation(() => {})

    await create(controllerFlags('/opt/peer/controller'), controllerClient(call))

    expect(call).toHaveBeenCalledWith(
      'terminal.create',
      expect.objectContaining({
        command: '/opt/peer/controller',
        controllerLaunch: { schemaVersion: 1 }
      })
    )
    expect(call.mock.calls[0]![1]).not.toHaveProperty('rendererBacked')
    expect(call.mock.calls[0]![1]).toMatchObject({ startupAgent: undefined })
  })

  it('refuses a host that cannot mint the controller role rather than creating a bare shell', async () => {
    const call = vi.fn()

    await expect(
      create(controllerFlags('/opt/peer/controller'), controllerClient(call, { supported: false }))
    ).rejects.toMatchObject({ code: 'controller_launch_unsupported' })
    expect(call).not.toHaveBeenCalled()
  })

  it('refuses when host reachability cannot be verified', async () => {
    const call = vi.fn()

    await expect(
      create(controllerFlags('/opt/peer/controller'), controllerClient(call, { reachable: false }))
    ).rejects.toMatchObject({ code: 'runtime_unavailable' })
    expect(call).not.toHaveBeenCalled()
  })

  it('requires --command', async () => {
    await expect(
      create(controllerFlags(undefined), controllerClient(vi.fn()))
    ).rejects.toMatchObject({ code: 'invalid_argument' })
  })

  it('requires an absolute command path on a local host', async () => {
    await expect(
      create(controllerFlags('controller'), controllerClient(vi.fn()))
    ).rejects.toMatchObject({ code: 'invalid_argument' })
  })

  it('refuses the agent role and a shell override alongside a controller', async () => {
    await expect(
      create(
        flags([
          ['worktree', WORKTREE],
          ['command', '/opt/peer/controller'],
          ['agent', 'codex'],
          ['controller', true]
        ]),
        controllerClient(vi.fn())
      )
    ).rejects.toMatchObject({ code: 'invalid_argument' })

    await expect(
      create(
        flags([
          ['worktree', WORKTREE],
          ['command', '/opt/peer/controller'],
          ['shell', 'bash.exe'],
          ['controller', true]
        ]),
        controllerClient(vi.fn())
      )
    ).rejects.toMatchObject({ code: 'invalid_argument' })
  })
})
