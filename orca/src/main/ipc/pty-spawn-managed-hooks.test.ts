import { describe, expect, it, vi } from 'vitest'
import { spawnMock } from './pty-ipc-mock-registry'
import { setupPtyIpcSuite } from './pty-ipc-test-harness'
import { getDefaultSettings } from '../../shared/constants'
import { registerPtyHandlers, setLocalPtyProvider } from './pty'

vi.mock('electron', () => import('./pty-ipc-mock-registry').then((m) => m.electronModuleMock()))
vi.mock('fs', () => import('./pty-ipc-mock-registry').then((m) => m.fsModuleMock()))
vi.mock('node-pty', () => import('./pty-ipc-mock-registry').then((m) => m.nodePtyModuleMock()))
vi.mock('node:child_process', async (importOriginal) =>
  (await import('./pty-ipc-mock-registry')).childProcessModuleMock(await importOriginal())
)
vi.mock('../opencode/hook-service', () =>
  import('./pty-ipc-mock-registry').then((m) => m.openCodeHookServiceModuleMock())
)
vi.mock('../mimo/hook-service', () =>
  import('./pty-ipc-mock-registry').then((m) => m.mimoHookServiceModuleMock())
)
vi.mock('../agent-hooks/server', () =>
  import('./pty-ipc-mock-registry').then((m) => m.agentHookServerModuleMock())
)
vi.mock('../pi/titlebar-extension-service', () =>
  import('./pty-ipc-mock-registry').then((m) => m.piTitlebarExtensionModuleMock())
)
vi.mock('../pwsh', () => import('./pty-ipc-mock-registry').then((m) => m.pwshModuleMock()))
vi.mock('../wsl', async (importOriginal) =>
  (await import('./pty-ipc-mock-registry')).wslModuleMock(await importOriginal())
)
vi.mock('../telemetry/client', () =>
  import('./pty-ipc-mock-registry').then((m) => m.telemetryClientModuleMock())
)
vi.mock('../telemetry/classify-error', () =>
  import('./pty-ipc-mock-registry').then((m) => m.classifyErrorModuleMock())
)
vi.mock('../cli/linux-terminal-orca-cli-shim', () =>
  import('./pty-ipc-mock-registry').then((m) => m.linuxCliShimModuleMock())
)
vi.mock('../memory/pty-registry', () =>
  import('./pty-ipc-mock-registry').then((m) => m.ptyRegistryModuleMock())
)
vi.mock('../agent-hooks/migration-unsupported-pty-state', () =>
  import('./pty-ipc-mock-registry').then((m) => m.migrationUnsupportedPtyModuleMock())
)
vi.mock('../codex/codex-pane-account-registry', () =>
  import('./pty-ipc-mock-registry').then((m) => m.codexPaneAccountRegistryModuleMock())
)
vi.mock('../codex/codex-state-db-backfill-recovery', () =>
  import('./pty-ipc-mock-registry').then((m) => m.codexBackfillRecoveryModuleMock())
)

describe('pty:spawn managed hook preparation', () => {
  const { handlers, mainWindow, createAgentClaimProvider, registerAgentClaimController } =
    setupPtyIpcSuite()

  it("prepares the launch's own agent before the CLI starts", async () => {
    const prepareManagedHooksForSpawn = vi.fn(async () => {})
    const settings = getDefaultSettings('/tmp')
    registerPtyHandlers(
      mainWindow as never,
      undefined,
      undefined,
      () => settings,
      undefined,
      undefined,
      { prepareManagedHooksForSpawn }
    )

    await handlers.get('pty:spawn')!(null, {
      cols: 80,
      rows: 24,
      cwd: '/tmp',
      launchAgent: 'codebuddy'
    })

    expect(prepareManagedHooksForSpawn).toHaveBeenCalledExactlyOnceWith({
      launchAgent: 'codebuddy',
      connectionId: undefined,
      wslDistro: null,
      isAdoptedPane: false,
      settings
    })
    // Why before the spawn: the CLI reads its settings file once at startup (#215).
    expect(prepareManagedHooksForSpawn.mock.invocationCallOrder[0]).toBeLessThan(
      spawnMock.mock.invocationCallOrder[0]!
    )
  })

  it('prepares it for a runtime-controller spawn too', async () => {
    const prepareManagedHooksForSpawn = vi.fn(async () => {})
    const provider = createAgentClaimProvider({
      spawn: vi.fn(async () => ({ id: 'pty-hook-prep', incarnationId: 'inc-hook-prep' }))
    })
    Object.assign(provider, { routesFreshSpawnsToLocalProvider: true })
    setLocalPtyProvider(provider as never)
    const controller = registerAgentClaimController({}, { prepareManagedHooksForSpawn })

    await controller.spawn({
      cols: 80,
      rows: 24,
      cwd: '/tmp/worktree',
      worktreeId: 'repo::/tmp/worktree',
      launchAgent: 'codebuddy'
    })

    expect(prepareManagedHooksForSpawn).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        launchAgent: 'codebuddy',
        connectionId: undefined,
        wslDistro: null,
        isAdoptedPane: false,
        settings: null
      })
    )
  })
})
