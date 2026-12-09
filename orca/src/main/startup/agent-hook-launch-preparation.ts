import { app } from 'electron'
import { is } from '@electron-toolkit/utils'
import {
  ensureSpawnManagedAgentHooks,
  resolveSpawnManagedHookTarget,
  type SpawnManagedHookRequest
} from '../agent-hooks/spawn-managed-hook-install'
import { shouldInstallManagedHooks } from './configure-process'

/**
 * Best-effort managed-hook install for the agent this PTY spawn is about to launch.
 *
 * Why awaited before the spawn rather than after: the CLI reads its settings file once at
 * startup, so an install that lands later leaves this whole run without a hook (#215).
 * Best-effort both ways: nothing here may block a launch, and a failure is logged, not thrown.
 */
export async function prepareManagedAgentHooksForLaunch(
  request: SpawnManagedHookRequest
): Promise<void> {
  const agent = resolveSpawnManagedHookTarget({
    ...request,
    installEnabled: shouldInstallManagedHooks(is.dev)
  })
  if (!agent) {
    return
  }
  try {
    await ensureSpawnManagedAgentHooks(request.settings, agent, {
      // Why: a packaged GUI inherits no shell PATH entry, so /opt/homebrew/bin and friends are
      // invisible to the presence probe without hydration — the same reason startup reconciles.
      shouldHydrateShellPath: app.isPackaged
    })
  } catch (error) {
    console.warn(`[agent-hooks] failed to prepare ${agent} hooks for launch:`, error)
  }
}
