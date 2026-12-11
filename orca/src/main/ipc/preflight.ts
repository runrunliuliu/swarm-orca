import { ipcMain } from 'electron'
import { readAgentCustomModels } from '../agent-custom-models-config-reader'
import type { AgentCustomModelsRead } from '../../shared/agent-custom-models-config'
import {
  detectInstalledAgentsWithShellPathHydration,
  detectRemoteAgents,
  detectRemoteWindowsTerminalCapabilities,
  refreshShellPathAndDetectAgents,
  runPreflightCheck
} from '../preflight/agent-detection'
import type {
  PreflightRuntimeContext,
  PreflightStatus,
  RemoteWindowsTerminalCapabilities
} from '../preflight/agent-detection'

// Why this file is thin: everything above the handler layer moved to
// ../preflight/agent-detection so the runtime can call it without ipcMain.
// Re-exported here so existing importers of `ipc/preflight` keep working.
export * from '../preflight/agent-detection'
import { readZCodeInteractiveCapability } from '../zcode/interactive-capability'

export function registerPreflightHandlers(): void {
  ipcMain.handle(
    'preflight:check',
    async (
      _event,
      args?: PreflightRuntimeContext & { force?: boolean }
    ): Promise<PreflightStatus> => {
      return runPreflightCheck(args?.force, args)
    }
  )

  ipcMain.handle('preflight:detectAgents', async (_event, args?: PreflightRuntimeContext) =>
    detectInstalledAgentsWithShellPathHydration(args)
  )

  // Why here: this is the one place that already answers "what can the installed agent CLIs
  // do", and the probe is cached, so a repeat launch costs nothing.
  ipcMain.handle('preflight:zcodeInteractiveCapability', async () =>
    readZCodeInteractiveCapability()
  )

  ipcMain.handle('preflight:refreshAgents', async (_event, args?: PreflightRuntimeContext) => {
    return refreshShellPathAndDetectAgents(args)
  })

  // Why: remote worktrees need agent detection on the SSH host, not the local
  // machine. This handler forwards the same KNOWN_AGENT_COMMANDS list to the
  // relay's preflight.detectAgents RPC, whose lookup command is selected on
  // the remote host so native Windows OpenSSH does not require a POSIX shell.
  ipcMain.handle(
    'preflight:detectRemoteAgents',
    async (_event, args: { connectionId: string }): Promise<string[]> => {
      return detectRemoteAgents(args)
    }
  )

  ipcMain.handle(
    'preflight:detectRemoteWindowsTerminalCapabilities',
    async (_event, args: { connectionId: string }): Promise<RemoteWindowsTerminalCapabilities> => {
      return detectRemoteWindowsTerminalCapabilities(args)
    }
  )

  // Why: the delivery confirmation offers the executing host's own configured
  // models (issue #250). `connectionId` reads through the SSH relay, `wslDistro`
  // through the WSL UNC home, and neither reads this machine's home.
  ipcMain.handle(
    'preflight:readAgentModelConfig',
    async (
      _event,
      args: { agent: string; connectionId?: string | null; wslDistro?: string | null }
    ): Promise<AgentCustomModelsRead> => {
      return readAgentCustomModels(args)
    }
  )
}
