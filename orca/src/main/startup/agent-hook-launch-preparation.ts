import { app } from 'electron'
import { is } from '@electron-toolkit/utils'
import {
  ensureSpawnManagedAgentHooks,
  resolveSpawnManagedHookTarget,
  type SpawnManagedHookRequest
} from '../agent-hooks/spawn-managed-hook-install'
import { shouldInstallManagedHooks } from './configure-process'

// Why: the install awaits a 10s shell-PATH hydration and a 5s Claude version probe on the
// miss path, so a guard sits above their documented worst case. Past it the install is
// abandoned, not cancelled: the launch proceeds hookless this once and the next launch retries.
const LAUNCH_HOOK_PREPARE_DEADLINE_MS = 15_000

/**
 * Best-effort managed-hook install for the agent this PTY spawn is about to launch.
 *
 * Why awaited before the spawn rather than after: the CLI reads its settings file once at
 * startup, so an install that lands later leaves this whole run without a hook (#215).
 * Best-effort both ways: a failure is logged, not thrown, and preparation that overruns the
 * deadline is abandoned so a stuck install cannot hold a terminal spawn open indefinitely.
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
  let deadline: ReturnType<typeof setTimeout> | undefined
  try {
    const timeout = new Promise<void>((resolve) => {
      deadline = setTimeout(() => {
        console.warn(
          `[agent-hooks] preparing ${agent} hooks for launch exceeded ${LAUNCH_HOOK_PREPARE_DEADLINE_MS}ms; launching without them`
        )
        resolve()
      }, LAUNCH_HOOK_PREPARE_DEADLINE_MS)
      deadline.unref()
    })
    try {
      await Promise.race([
        ensureSpawnManagedAgentHooks(request.settings, agent, {
          // Why: a packaged GUI inherits no shell PATH entry, so /opt/homebrew/bin and friends are
          // invisible to the presence probe without hydration — the same reason startup reconciles.
          shouldHydrateShellPath: app.isPackaged
        }),
        timeout
      ])
    } finally {
      clearTimeout(deadline)
    }
  } catch (error) {
    console.warn(`[agent-hooks] failed to prepare ${agent} hooks for launch:`, error)
  }
}
