import type { GlobalSettings } from '../../shared/global-settings-types'
import type { AgentHookInstallStatus, AgentHookTarget } from '../../shared/agent-hook-types'
import { isManagedAgentHookTarget } from '../../shared/managed-agent-hook-targets'
import { isAgentStatusHooksEnabledForAgent } from '../../shared/agent-status-hooks-setting'
import { isTuiAgent } from '../../shared/tui-agent-config'
import { getManagedAgentHookStatus, installManagedAgentHooks } from './managed-agent-hook-controls'

export type SpawnManagedHookSettings = Partial<
  Pick<GlobalSettings, 'agentCmdOverrides' | 'agentStatusHooksEnabled' | 'disabledTuiAgents'>
> | null

export type SpawnManagedHookRequest = {
  /** Declared agent of this launch, straight from the spawn payload (unvalidated). */
  launchAgent: unknown
  /** Set for an SSH pane: the remote host's relay installers own its hooks. */
  connectionId?: string | null
  /** Set for a WSL pane: its CLI reads the guest's config, not this host's. */
  wslDistro: string | null
  /** An adopted pane reattaches to a CLI that already read its settings file. */
  isAdoptedPane: boolean
  settings: SpawnManagedHookSettings
}

export type SpawnManagedHookGate = { installEnabled: boolean }

/**
 * The managed-hook agent this launch must have hooks for before its CLI starts, or null.
 *
 * Why this cannot stay on the startup reconcile: "this CLI exists" is a fact that changes while
 * Orca runs (installed, moved to another PATH entry, re-installed under a new prefix), and the
 * startup pass has already returned by then. Without an install point here the first launch of
 * such an agent runs with no hook and its status stays idle forever (#215).
 */
export function resolveSpawnManagedHookTarget(
  request: SpawnManagedHookRequest & SpawnManagedHookGate
): AgentHookTarget | null {
  // Why: mirrors the startup gate — a build that does not install hooks at start must not install
  // them at spawn either, and an adopted pane starts no CLI that would read the settings.
  if (!request.installEnabled || request.isAdoptedPane) {
    return null
  }
  // Why: SSH panes install through the relay and WSL panes inside the distro; neither reads this
  // host's agent config, so writing here would create a file nothing consults.
  if (request.connectionId || request.wslDistro) {
    return null
  }
  const agent = request.launchAgent
  if (!isTuiAgent(agent) || !isManagedAgentHookTarget(agent)) {
    return null
  }
  // Why: honors the global switch (which install() does not read) and the per-agent opt-out.
  return isAgentStatusHooksEnabledForAgent(request.settings, agent) ? agent : null
}

/**
 * Make this launch's managed hooks current before its CLI reads them.
 *
 * Why the cheap status read first: an unconditional install would rewrite the agent's settings
 * file on every spawn, and an agent whose CLI is missing would pay a shell PATH hydration each
 * time. Only a missing/partial/error status — the state a newly installed CLI leaves behind —
 * pays the install.
 */
export async function ensureSpawnManagedAgentHooks(
  settings: SpawnManagedHookSettings,
  agent: AgentHookTarget,
  options: { shouldHydrateShellPath?: boolean } = {}
): Promise<AgentHookInstallStatus | null> {
  const current = getManagedAgentHookStatus(agent)
  if (current?.state === 'installed') {
    return current
  }
  const results = await installManagedAgentHooks(settings, {
    agents: [agent],
    ...(options.shouldHydrateShellPath === undefined
      ? {}
      : { shouldHydrateShellPath: options.shouldHydrateShellPath })
  })
  return results[0] ?? null
}
