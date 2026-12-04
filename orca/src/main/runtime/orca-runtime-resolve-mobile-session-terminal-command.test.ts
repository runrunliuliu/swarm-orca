import { describe, expect, it } from 'vitest'
import type { TuiAgent } from '../../shared/tui-agent'
import type { SleepingAgentLaunchConfig } from '../../shared/agent-session-resume'
import { OrcaRuntimeService } from './orca-runtime'

class CommandRuntime extends OrcaRuntimeService {
  resolveCommand(
    args: {
      command?: string
      agent?: TuiAgent
      launchAgent?: TuiAgent
      launchConfig?: SleepingAgentLaunchConfig
      env?: Record<string, string>
      envToDelete?: string[]
    },
    connectionId: string | null = null
  ) {
    return this.resolveMobileSessionTerminalCommand(
      { id: 'folder:test', path: '/test', connectionId, repo: null, folderWorkspace: null },
      args
    )
  }
}

describe('prepared paired Trae terminal commands', () => {
  it.each([null, 'ssh-test'])('repairs a prepared launch on host %s', async (connectionId) => {
    const runtime = new CommandRuntime()
    Object.assign(runtime, { getAgentLaunchPlatformForWorkspace: () => 'linux' })
    const launchConfig = { agentCommand: 'traecli --yolo', agentArgs: '--yolo', agentEnv: {} }
    const result = await runtime.resolveCommand(
      {
        command: 'traecli --yolo',
        launchAgent: 'trae',
        launchConfig,
        env: { CUSTOM_VALUE: 'keep' },
        envToDelete: ['OLD_VALUE']
      },
      connectionId
    )
    expect(result).toMatchObject({
      command: 'traecli --no-daemon --yolo',
      launchAgent: 'trae',
      launchConfig: { ...launchConfig, agentCommand: 'traecli --no-daemon --yolo' },
      env: { CUSTOM_VALUE: 'keep' },
      envToDelete: ['OLD_VALUE']
    })
    expect(launchConfig.agentCommand).toBe('traecli --yolo')
  })

  it('also recognizes the agent field and preserves a positional prompt', async () => {
    const runtime = new CommandRuntime()
    Object.assign(runtime, { getAgentLaunchPlatformForWorkspace: () => 'linux' })
    expect(
      await runtime.resolveCommand({
        command: "traecli --yolo -- '--no-daemon'",
        agent: 'trae'
      })
    ).toMatchObject({ command: "traecli --yolo --no-daemon -- '--no-daemon'", launchAgent: 'trae' })
  })

  it.each([
    'traecli --no-daemon --yolo',
    'sh -c \'exec traecli --no-daemon "$@"\' wrapper-dispatch --yolo'
  ])('preserves an isolated launch or an opaque wrapper: %s', async (command) => {
    const runtime = new CommandRuntime()
    Object.assign(runtime, { getAgentLaunchPlatformForWorkspace: () => 'linux' })
    expect((await runtime.resolveCommand({ command, launchAgent: 'trae' })).command).toBe(command)
  })

  it.each(['powershell.exe', 'cmd.exe', 'git-bash'])(
    'uses the execution host shell for Windows %s launches',
    async (terminalWindowsShell) => {
      const runtime = new CommandRuntime()
      Object.assign(runtime, {
        getAgentLaunchPlatformForWorkspace: () => 'win32',
        store: { getSettings: () => ({ terminalWindowsShell }) }
      })
      expect(
        (
          await runtime.resolveCommand({
            command: 'traecli --yolo -- "hello world"',
            launchAgent: 'trae'
          })
        ).command
      ).toBe('traecli --yolo --no-daemon -- "hello world"')
    }
  )

  it('does not turn arbitrary shell commands into managed agent launches', async () => {
    const runtime = new CommandRuntime()
    expect((await runtime.resolveCommand({ command: 'traecli --help' })).command).toBe(
      'traecli --help'
    )
    expect(
      (await runtime.resolveCommand({ command: 'codex --yolo', launchAgent: 'codex' })).command
    ).toBe('codex --yolo')
  })
})
